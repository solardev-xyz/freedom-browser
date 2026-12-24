# Development

This guide covers local setup, the repository layout, tests, debugging, and development builds. Read [CONTRIBUTING.md](../CONTRIBUTING.md) before proposing a change.

## Prerequisites

- Node.js 24 LTS. The pinned version is in [`.nvmrc`](../.nvmrc).
- npm, included with Node.js.
- Git.
- Platform build tools required by Electron native modules.
- On Linux, the udev and libusb development headers for the Ledger HID module (`node-hid`, which main's HID host uses and `npm ci` rebuilds for Electron). At run time `node-hid` uses its hidraw binding on Linux (main never switches it to libusb), but its build compiles the libusb target too, so both header packages are needed. On Debian/Ubuntu:

  ```bash
  sudo apt install libudev-dev libusb-1.0-0-dev
  ```

  This is the same pair CI installs in [`install-linux-native-deps`](../.github/actions/install-linux-native-deps/action.yml). Without them, `npm ci` fails in `electron-builder install-app-deps` while building `node_modules/node-hid`; install the packages and run `npm ci` again.

- Optional, for the bundled Tor client only (`npm run tor:download`): a Rust toolchain at or above the pinned Arti release's MSRV (`MIN_RUST_VERSION` in [`scripts/fetch-arti.js`](../scripts/fetch-arti.js); the script checks before building). Arti is compiled from crates.io rather than downloaded, for the host platform only. On Linux that build also needs OpenSSL development headers, and `libsqlite3-dev` when `pkg-config` is installed; on Windows it needs the x64 MSVC tools (the same developer shell the Myotis supervisor build uses), and the script asks Arti for its `static-sqlite` feature there because Windows ships no system SQLite for `libsqlite3-sys` to link.

With `nvm` installed, select the repository version with:

```bash
nvm install
nvm use
```

## Set up and run

```bash
git clone https://github.com/solardev-xyz/freedom-browser.git
cd freedom-browser
npm ci
npm run ant:download
npm run ipfsd:download
npm run myotis:download
npm run myotis:build-supervisor
npm start
```

**Linux: `chrome-sandbox` must be setuid root.** On distributions that restrict unprivileged user namespaces through AppArmor (Ubuntu 24.04 and later ship `kernel.apparmor_restrict_unprivileged_userns=1`), Chromium falls back to its SUID sandbox helper, and `npm start` aborts with `The SUID sandbox helper binary was found, but is not configured correctly` and `exited with signal SIGTRAP`. Electron downloads its binary on first launch rather than during `npm ci`, so fetch it first, then hand the helper to root:

```bash
npx --no install-electron
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

Repeat all three commands after every `npm ci` and every Electron version bump: both discard the binary, and the fresh download is owned by you again. `--no-sandbox` is for throwaway headless runs only — the headless skill in `.claude/skills/run-freedom/`, the packaged CI smoke tests, and the source-tree Playwright e2e runs on Linux use it. The `harness` and `live` projects get it from Playwright's own Electron launcher, which adds it on Linux unless a test opts in with `chromiumSandbox: true`, so `npm run test:e2e` does not exercise the sandbox there. The `packaged` projects bypass that launcher and start the binary themselves, so they only add it when you set `FREEDOM_E2E_NO_SANDBOX=1` (see below) — without it, a packaged run on such a distribution hits the same SUID abort unless that build's own `chrome-sandbox` is setuid root. Don't develop with `--no-sandbox`, because a browser running with the renderer sandbox disabled hides real behaviour.

Swarm and IPFS start automatically by default, while Radicle and Myotis are opt-in under **Settings → Nodes → Startup**. IPFS runs on freedom-ipfsd, a service process (freedom-core design 0007), fetched by `npm run ipfsd:download`; without it, IPFS reports `freedom-ipfsd binary not found`. `FREEDOM_IPFSD_PATH` points a development build at another build of the binary. Private windows get a second, memory-only freedom-ipfsd process, started on their first IPFS request, with an instance of its own for each window. It is the only IPFS node: the in-process add-on it replaced, and its rollback, are gone (design 0007, step 9). The binary's `hold-lock` is the IPFS data directory's gate: profile delete holds it while it removes a profile's IPFS data. A development build without the binary goes on ungated, with a warning; a packaged build ships it, and refuses such a delete without it. Radicle runs on freedom-radicled, a service process (freedom-core design 0008), fetched by `npm run radicled:download`; without it, Radicle reports `freedom-radicled binary not found`. `FREEDOM_RADICLED_PATH` points a development build at another build of the binary. It is the only Radicle node: the in-process add-on it replaced, and its rollback, are gone (design 0008, step 10). Enable Radicle for the profile under **Settings → Nodes**. The node's key comes sealed from the identity core at each start, so on a profile with a vault it waits for the vault's unlock, and a profile without one runs with a throwaway key. Its first start on a home removes `keys/radicle` (the switch): an identity an older build's add-on generated there ends, though what it published stays. The service binds no control socket, so the `rad` CLI can't attach to Freedom's node; a developer setting may reopen it later. The reads main collects (the node and repository listings, a repository's info and seeders, the identity) go to the service, and so do the `rad:` and `radapi:` pages (the repository viewer and dweb pages' repository reads): each request takes the dweb fetch admission and streams the service's answer, and a page that goes away cancels its read. Seeding fetches run on the service too: the seeds and the default repository's clone after each start, a seed's or a sync's fetch with its progress (peer failures past eight come as one summary with their count), and its cancel. The Radicle DID shown is the running node's, from its start (a throwaway key's is marked so); while the vault is unlocked, the DID its next start will use is shown apart, and nothing reads `keys/`. While the node runs with a throwaway key, COB writes and the GitHub bridge's import are refused (`needs_vault`); creating, locking or deleting the vault changes that only at the node's next start. The COB writes (issues, their comments and states, patch comments) and unseeding run on the service, each on the node generation that was running when it was admitted. A write the node took but didn't confirm (it failed partway, or the process stopped or crashed with it in flight) is reported as possibly recorded (`outcome_unknown`), and never sent again. Onboarding writes no Radicle identity, since the derived one arrives sealed at each start; only a forced re-injection changes the identity: the node stops, the identity core wipes its state and removes the key files under the home's gate, writing no key, and the node starts again once that write is installed. While another process holds the home, or the core couldn't finish the write, the node stays stopped and the write is retried. A start that runs out of time reconciling the Radicle data shows "Radicle is still repairing its data" in the Nodes menu, with Retry, which continues where it left off. Each repository the service quarantined because it couldn't repair it shows there as "Radicle couldn't repair <name>", with the kind and step, and Remove: after a confirmation, the service deletes its local copy (`rad.remove_repo`, bound to the record main showed). The GitHub bridge's import runs on the service too, in a one-shot freedom-radicled `import` process: the node stops, the process reconciles the Radicle data and imports the bridge's clone (made in the OS's temporary directory, outside Freedom's own directories, and only read), and the node starts again. On a profile with a vault the import waits for its unlock, as a start does; it's refused in private windows and while the node runs with a throwaway key. An import cut off once it has started (a crash, a kill, or its 300 s deadline) is reported as possibly imported, and the node's next start reconciles the data. freedom-radicled's `hold-lock` is the Radicle home's gate: the alias rewrite and profile delete take it. A development build without the binary runs them ungated, with a warning; a packaged build ships it. Install optional Tor support with `npm run tor:download` (macOS, Linux, and Windows x64 — it compiles Arti for the host), then enable it under **Settings → Advanced**; the Tor rows stay hidden until that binary exists.

The approvals document always runs (freedom-core design 0011, steps APS-1 to APS-5 and the step after them): each window has a panel of its own, beside the content below the toolbar where the wallet sidebar shows its prompts, that shows the dApp prompt main holds for the tab in front and takes the decision on it, while the page makes room for it; the chrome's own prompt screens no longer decide (`src/main/approvals/`, `src/renderer/approvals/`). The wallet's own approvals (a send, a Safe send, a held payment's resend, replacement or close, an executor's fee) ask there too, and their tokens are minted only on the user's approval in the panel (APS-3). The Safe signing boards show there too, run by main (APS-3b): a page's Safe message and Safe send, and the wallet's own SafeTx, each with the owner to sign picked in the panel, a vault unlock and an executor's fee asked there, and a discard asked twice; only a phone owner's QR stays in the sidebar, in the window that asked. A view over 256 KiB (very large transaction data, typed data or a message) comes to the panel in parts and still shows in full; a fee above the threshold is asked about once, in the panel, not first in the chrome; and a held payment's resend is asked again only when the payment was replaced, saying so (APS-4). An x402 payment (a 402's Pay on the sidebar card) and an edit of a site's auto-pay cap ask there too, with main's record of the payment and of the cap, so the chrome mints no approval of its own; an x402 payment's phone job goes to the window that hosts its tab, and an auto-pay within a cap still asks nothing (APS-5). What the Swarm node's own wallet spends asks there too (`wallet.swarm_storage`, `src/main/swarm/publish-setup-service.js`): a storage plan bought, a batch extended or grown, and the chequebook deposit topped up are chosen in the sidebar, and the node is told to pay only on the panel's approval of main's record of the purchase, bound to the node wallet, chain, node run and chequebook, asked again when a later price takes more. The bundled Ant broadcasts every transaction through main's chain bridge (`ant-chain-bridge.js`), and `node-spend-policy.js` lets one out only within an approved purchase's own ceilings (the swap, the storage, the deposit and the gas, each apart, counted across retries), or Ant's own chequebook refill within the weekly cap set in the panel (`refill-cap.js`, `wallet.swarm_credit`, none by default), or a value-free deploy, cheque cash or withdrawal; anything else that moves value is refused. An external node doesn't use the bridge. The Agent's `node_request` refuses Ant writes that spend from the node's wallet; its `swarm_storage` runs the same storage setup, asking in the panel of the conversation's window, and Freedom's chrome and internal pages may only read the Ant API (`ant-api-guard.js`). The agent's own transfer sends a phone account's job to the agent's window, the one whose chrome owns its conversation; a page's request in Agent custody already goes to the window that hosts its tab, and a closed window gets nothing (REMOTE_NO_UI). It has no switch to turn it off.

Myotis also requires its small supervisor built from checked-in source with an
already installed C compiler: Apple clang/CLT on macOS, a native C compiler on
Linux, or an **x64 MSVC developer shell** on Windows. No compiler is downloaded
by the helper build. `npm run build` and `npm run dist` build it before binary
checks, including each requested macOS architecture. Foreign targets require
helpers built on the target host and placed in `myotis-bin/<os>-<arch>/`.
The standalone Windows Node-only supervisor checks passed at `fa14433f`;
that is not Electron or packaged-app qualification for this merged branch.
Missing tooling is a build blocker, not authorization to omit the helper.
On the Agent branch, macOS `npm start` prepares both native supervisors through
`scripts/prepare-native-supervisors.js`; Linux/Windows development retains the
explicit Myotis build command. The same hook prepares both packaging inputs,
and `scripts/sign-native-supervisors.js` composes workspace manifest sealing
with the Myotis helper's restricted entitlements.
See [Myotis isolation and qualification](myotis-process-isolation.md).

### Colibri's verifier (freedom-colibrid)

Colibri verifies chain reads in freedom-colibrid (freedom-core design 0014): a confined process per chain with no network of its own, whose every fetch main makes through the session (its proxy and Tor included) and only in the shapes the design's fetch contract allows. Myotis's checkpoint check runs in a one-shot freedom-colibrid process. Since COL-6 nothing else verifies Colibri's reads: the WASM workers and the `@corpus-core/colibri-stateless` package are gone. `npm run colibrid:download` fetches the pinned release into `freedom-colibrid-bin/<os>-<arch>/` and checks the pinned digest of its `SHA256SUMS` and the archive's checksum; in CI (GitHub Actions) it also verifies the build provenance with `gh attestation verify`. A development build without the binary has no Colibri: each read fails and moves on to its next source. `FREEDOM_COLIBRID_PATH` points a development build at another build of the binary, whatever release it reports.

What differs from the WASM verifier it replaced (design 0014, Deviations):

- Reads Colibri can't prove are refused before any fetch: `eth_gasPrice`, `eth_feeHistory`, `eth_call`, `eth_estimateGas` and every other method outside its list (`Method <m> is not supported`), and reads at a block other than `latest`, a number or a hash (`pending`, `safe`, `finalized`, …) or account reads at any but `latest` (`Colibri cannot prove <method> …`). The chain router sends none of them; their next source answers.
- A read still waiting on the network at its deadline ends then (`Colibri request cancelled at its deadline`), as no fault and without ending any other read.
- At most three processes run at once, private windows' included: a read for a fourth chain while the other three are busy fails at once with `Colibri service busy`, and a process idle for 10 minutes exits.
- A crash names only the read whose step was running; the process's other reads are sent once more to its successor.
- Each chain has its own store, `<userData>/colibri/<chain>/` (at most six), so each chain's first read after the update starts cold; the flat files the WASM verifier left beside them are left alone. A private window's process keeps its store in memory and ends with the last private window.
- Fetch errors name their URL as `<url>`.

The Colibri suites run on the real binary (skipped without it, failed without it under `FREEDOM_COLIBRID_REQUIRED=1`, as CI sets): `colibri-service-contract`, `chain-verified`, `colibri-private-store`, `colibri-outage-parity`, `colibri-replay-parity`, `colibrid-pin` and `checkpoint-colibrid`. They hold the service to the WASM verifier's recorded outcomes: freedom-core's vectors (`vectors/colibri.json` and `vectors/fixtures/colibri/` from one checkout, which `colibri-replay-parity` replays and `colibri-outage-parity` reads, through `FREEDOM_CORE_COLIBRI_VECTORS`), and the outcomes `test/fixtures/colibri/` recorded before the WASM path was removed. An outcome that differs by design names its deviation. The replay's transaction-cache cases need the C core's clock fixed, which only a debug build with the `testhooks` feature can do; they run when `FREEDOM_COLIBRID_TESTHOOKS_PATH` names one, built in a freedom-core checkout with `cargo build --features testhooks` in `services/freedom-colibrid`. `colibri-no-wasm` fails if anything under `src/`, `test/`, `test-e2e/` or `scripts/` reaches the removed package, which an old or shared `node_modules` may still hold. The gated live run reads blocks, a transaction, its receipt and a balance from the default provers on mainnet and Gnosis through chain-verified, holds the recording's block, transaction and receipt to their recorded answers and today's latest block to the recording's, and the rest to itself; no pull-request job runs it:

```bash
npm run colibrid:download
FREEDOM_CORE_COLIBRI_VECTORS=../freedom-core/vectors/colibri.json \
  npx jest src/main/ens/colibri-replay-parity.test.js src/main/ens/colibri-outage-parity.test.js
COLIBRI_SERVICE_E2E=1 FREEDOM_CORE_COLIBRI_VECTORS=../freedom-core/vectors/colibri.json \
  npx jest src/main/__tests__/integration/colibri-service-e2e.test.js
```

`.github/workflows/colibri-live.yml` runs the live run and the Colibri suites on Linux, macOS and Windows. It runs on a push to a `colibri-live/<name>` branch: `git push origin HEAD:colibri-live/<name>`.

### Swarm through the core (freedom-cored)

Swarm runs on freedom-cored's swarm thread (freedom-core design 0015), the only Swarm backend in every build, packaged included: `window.swarm` (`src/main/page/page-swarm-core.js`), freedom://publish, the Storage screen's batches and the agent's publication send the core `swarm.*` requests, and main's executor (`src/main/core/swarm-shell.js`) makes the core's node calls on main's transport. The Swarm stores (the feed store, the manifest grants and the publish history) are the core's: every hello names `swarm_stores`. Main keeps only the subscription sockets the core's `shell.swarm_subscribe` opens.

Its gates, beside the executor's unit suites (`swarm-shell`, `swarm-shell-uploads`, `swarm-grammar.vectors`, `swarm-tree.vectors`):

- **The real-core gate** (`src/main/core/swarm-shell.integration.test.js`): `swarm.stamps` and a 50 MiB `swarm.publish` of 100 files through the pinned core, which ends the connection (exit 76) on any frame of main's it doesn't take. It needs the binary, as the other real-core suites do (`node scripts/fetch-freedom-cored.js`); CI's `e2e-desktop` job runs it on each OS with `FREEDOM_CORED_SWARM_TEST=1`.
- **Every form through a session proxy** (`src/main/__tests__/integration/swarm-shell-proxy.test.js`): every honest scenario of the core's Swarm grammar played through the executor in a real Electron process, against a remote node behind a SOCKS proxy on the session. It also holds point 6 where Chromium's stack would break it: a node that hangs up gets each write once, on a write session of its own with the session's proxy and its own guard (`src/main/swarm/ant-write-sessions.js`, #1344), and a read at most twice; and the app's NetLog shows no request but the node's. It needs the Swarm vectors (`FREEDOM_CORE_SWARM_VECTORS`, freedom-core's `vectors` directory at CI's pin) and runs with the other proxy suites.
- **The bundled node** (`src/main/core/swarm-shell-node.integration.test.js`, gated by `SWARM_NODE_E2E=1`): antd, offline, with its chunk cache seeded from the vectors, answers `feed-v1`'s index lookup with `swarm-feed-index`, and takes chunked `/bzz` and `/bytes` uploads. It needs `npm run ant:download` and the vectors; CI runs it on Linux.
- **Peaks and resident memory** (`FREEDOM_SWARM_PEAKS=1`, in the real-core suite): main's resident memory through the largest whole reply, 64 concurrent maximum calls and the 50 MiB publish, printed with the figures. They depend on the allocator and the machine, so no CI job runs them.

```bash
node scripts/fetch-freedom-cored.js && npm run ant:download
FREEDOM_CORED_PATH=freedom-cored-bin/linux-x64/freedom-cored FREEDOM_SWARM_PEAKS=1 \
  npx jest src/main/core/swarm-shell.integration.test.js
SWARM_NODE_E2E=1 FREEDOM_CORE_SWARM_VECTORS=../freedom-core/vectors \
  npx jest src/main/core/swarm-shell-node.integration.test.js
FREEDOM_CORE_SWARM_VECTORS=../freedom-core/vectors \
  npx jest src/main/__tests__/integration/swarm-shell-proxy.test.js
```

### Ledger through the core (freedom-cored)

The Ledger runs in freedom-cored (freedom-core design 0016, LDG-3), in every build, packaged included: there is no switch and no other Ledger path. The core builds and checks every APDU, and main carries each one to the device, through its relay for the core's `shell.ledger_apdu` (`src/main/core/ledger-relay.js`) and its HID device (`src/main/wallet/ledger/hid-device.js`). Main has no Ledger library of its own: hw-app-eth and its transport left with LDG-3's last step, and the HID layer uses only `node-hid` and `@ledgerhq/hw-transport-node-hid-noevents`' HID framing.

Discovery and adding (Connect Hardware Wallet), every Ledger signature (the send screen, a page's requests, a Ledger owner's Safe signatures) and a Ledger's x402 payments go through the core; the send screen's Cancel and the approvals panel's Reject stop the device while it waits, and a Ledger that can show only hashes (a Nano S) gets the hash-only warning first. The warning leads with a caution that says on its own what the device won't show, then both hashes. Main counts it on screen, and lets the device ask, only when all of this holds. In the approvals panel (`src/renderer/approvals/approvals.js`), the caution and both hashes are each whole between the Ledger line and the action row and inside every element around them that clips (where the whole warning fits there, all of it is), in a visible document, and main sees the panel shown, not under the phone panel, in a visible, unminimized window. Over the tab (`src/renderer/lib/wallet/ledger-hash-only-notice.js`), the caution, both hashes and Cancel are each whole inside the window, left of the panel's column while main's approvals or phone panel shows there, and inside every element around them that clips; at the centre and four inset corners of each, `elementFromPoint` gives that element back (nothing in the chrome paints over it, and no modal dialog makes it inert); no open popover or modal dialog overlaps any of them; the document is visible; and main sees a visible, unminimized window. For both, the window must be in front: visible, not minimized, focused, taking input (enabled), and with no native dialog Freedom opened over it (`src/main/windows/native-dialogs.js`: every `dialog.show*` call goes through it, and a download's own save picker is counted too). Focus and input are main's signals for what the page can't see: a native window over Freedom's (its own Print settings, a page's `confirm` or `alert`, the About box, another application's window) normally takes the focus, and a platform modal that leaves it the focus may disable it instead. They are not stacking order: a window that sits over Freedom's while leaving it focused and enabled (one that stays on top, for instance) is not seen. A warning for a window not in front is put up only once it is. While one is up and unreported, main watches its window: a blur, a dialog opening over it, the phone panel coming over the approvals panel, or a look every 250 ms that finds it out of front marks it stale, and a stale warning's report is turned down, as is one that comes while the window is out of front. Each time the window comes back in front (it gets the focus, the last dialog over it closes, the phone panel goes, or a look finds it so) main sends the warning again, for a fresh report; a stale report from a window already back in front gets that at once, so a return just before the relay's deadline still makes it. The chrome notice's Cancel still reaches its operation by the id the notice had before it was sent again. The look is there because not every change says so (a sheet over a macOS window takes the focus and gives it back with no event); a window that goes out of front and back between two looks with no event at all is the one return main can miss. If the report doesn't come, the relay stops waiting after 10 s (or the device's own deadline), the signature ends, and the device never shows the hashes. While the Ledger signs a wallet send, main holds that window's approvals panel (`holdApprovalsForDeviceWait` in `src/main/approvals/approvals-document.js`, from `ledgerTurn` in `src/main/wallet/wallet-ipc.js`): a prompt that comes meanwhile waits off screen, counted on the wallet button, its deadline and those behind it in front paused, and shows once the device has answered or the Cancel has come, so nothing covers the send screen's Cancel. What already covers the sidebar (a page's or Safe owner's request still on the device, a phone's code) stays, since the core's Ledger lane queues the send behind it; it then shows a line with the send's own Cancel ("Your Ledger is waiting for: Send 0.01 xDAI"). An x402 auto-payment from a device account waits for that Ledger before it is authorized. A chrome that reloads or goes cancels its Ledger send.

The HID device:

- **One per operation.** It opens at the operation's first APDU, exchanges one APDU at a time under the APDU's `deadline_ms` (no answer in 15 s is `unresponsive`; in 5 minutes, for the APDU the user confirms, `timeout`), and lets go at once on `detach()`, on the core's cancel and on any failure, without waiting for the exchange in flight. It fails only as `not_found`, `busy`, `disconnected`, `unresponsive` or `timeout`.
- **node-hid runs in a utility process, the HID host** (`src/main/wallet/ledger/hid-host.js`), never in main (the LDG-3 plan's R1). node-hid's close can free memory a pending Windows read or write still owns: 2.1.2's and 3.4.0's alike (the host's header has the lines). So whenever an exchange may be in flight (a cancel, a deadline, a failure), main kills the host, and the OS closes the handle and finishes the pending I/O. The host closes a handle itself only once its last exchange was answered, when nothing is pending. The next operation forks a new host only after the old one has exited, so the old handle is closed before the new one opens (R5). The host's exit fails the exchange in flight `disconnected`.
- **A kill always lands, and main never waits forever for the exit.** Electron can't kill a utility process before it has spawned (`kill()` returns false), so main posts nothing to a host until it has spawned, and a host killed before then is ended as it spawns, having got nothing. A killed host still running 2 s later gets SIGKILL (POSIX; Windows' kill already terminates it). If it still hasn't exited 5 s after the kill, main gives up on it and the next operation forks a fresh host: that host was never sent anything, or was sent a kill it can't catch, so it can't use the device again; only the OS still has to close its handle (on macOS the fresh host's open is `busy` until then). A host that was sent an exchange and that no kill reached is never given up on: no host is forked beside it, and each operation fails `disconnected` at once, trying the kill again, until one goes out.
- **The host's replies are bounded before anything is decoded.** Electron deserializes whatever a utility process posts in main before any check can run, so the host never posts its replies: it writes them as length-prefixed frames on its stdout (at most 273 bytes each; an answer or a failure, nothing else). Main reads the bytes with its own reader and builds each reply itself, one per exchange in flight. A frame out of bounds or of another shape, a reply main doesn't expect, or any message on the host's message channel kills the host, and main reads nothing more from it. Anything else in the host that would print to stdout goes to stderr.
- **The host's environment is an allowlist,** never main's: only a marker variable on Linux and macOS (hidraw and IOKit read none), plus `SystemRoot`, `SystemDrive` and `windir` on Windows. The marker matters: Electron hands a utility process given an empty `env` all of main's environment.
- **In the host,** each exchange polls hidapi's non-blocking `readTimeout(0)` (every 1 ms for 100 ms after the write, every 5 ms up to 1 s, then every 20 ms). Frames use `@ledgerhq/hw-transport-node-hid-noevents`' HID framing. A report on another channel is dropped; one on the operation's channel must be exactly 64 bytes. Main draws each operation's channel, and never draws again one whose exchange it let go of mid-flight while it runs, since the device may answer on it later. Once all 65,536 are used up so, each new operation is refused (`disconnected`, "no HID channel left") until Freedom restarts.
- **The unit suites** (`hid-device.test.js`, `hid-host.test.js`) run the host in-process against `test/helpers/fake-node-hid.js`, whose hosts spawn a tick after the fork and ignore a kill before then, as Electron's do. The fake records any read or write on a closed handle, any blocking or threadpool read, and any close while the handle's I/O may be pending. Scripted launches cover the kill timeline and the reply frames.
- **The device probe** (`hid-device.probe.test.js`, gated by `LEDGER_DEVICE_E2E=1`) skips its device steps when no Ledger is plugged in; its first step needs none. Run it on Linux, macOS and Windows with a Ledger unlocked in the Ethereum app, Ledger Live closed and, on Linux, Ledger's udev rules installed. Run it under Electron's Node: the host is then a Node child on the same runtime, and one step starts Electron's main process to run the host in a utility process, as main does (on Linux that step needs a display: a desktop session, or `xvfb-run`). `LEDGER_DEVICE_E2E_INTERACTIVE=1` adds the steps that need hands on the device. It sends `B0 01` and, with hands, `E0 02 01 00` (show an address), and signs nothing.

```bash
LEDGER_DEVICE_E2E=1 ELECTRON_RUN_AS_NODE=1 npx electron node_modules/jest/bin/jest.js \
  --runInBand src/main/wallet/ledger/hid-device.probe.test.js
# PowerShell
$env:LEDGER_DEVICE_E2E=1; $env:ELECTRON_RUN_AS_NODE=1
npx electron node_modules/jest/bin/jest.js --runInBand src/main/wallet/ledger/hid-device.probe.test.js
```

The fake can't show what the OS and the device do, so on each OS the probe must show the following. It prints what it saw at the end:

1. One operation opens at its first APDU, gets the Ethereum app's `B0 01` answer, and closes at its end. This also shows the device's reports are 64 bytes on that OS; anything else fails here.
2. The time per APDU over 50 exchanges (R3).
3. 100 operations in one host, each closing its handle (nothing pending) before the next opens, with no host killed. On macOS this reopens the seized device right after each close (R5).
4. 100 operations let go of 0 to 21 ms after the write, each killing its host, each followed by an operation in a fresh host that gets its own answer. There must be no crash and no hang. Every new open must succeed once the old host has exited, which is the seized device on macOS (R5). Late answers are dropped reports, never an answer.
5. Through Electron's main process and a real utility process, with or without a Ledger: the first operation let go of in the same turn as its first exchange, before its host has spawned. That host must end as it spawns, and the next operation must get a fresh host well within 5 s (its answer, or `not_found` with no Ledger). On Linux it also reads the fresh host's environment (the marker only) and checks node-hid is loaded in it.
6. The same with a Ledger: an answer, a let-go that kills the host, and an answer from a fresh host (R8: node-hid loads in a utility process on that OS, under the host's allowlisted environment).
7. With hands: a cancel while the device shows an address lets go at once. The next APDU while that prompt shows gets an error status or nothing in 15 s (0016's `LEDGER_BUSY` or `LEDGER_UNRESPONSIVE`; record which). After you reject the prompt on the device, the next operation works.
8. With hands: an unplug mid-read is `disconnected` right away, not at the deadline. Plugged back in, the next operation works.

A packaged build adds what the probe can't reach (R8): the utility process loading node-hid from `app.asar.unpacked`, and on macOS the helper's signature under the hardened runtime. Check those in a packaged build.

**Recording a real Ledger's answers** (`scripts/ledger-record.js`, development only, never packaged) writes one device's file in the form of freedom-core's `vectors/ledger-devices.json`, for the core's replay test. Use a Ledger reset to the public test phrase (`abandon` ×11, `about`) and never funded: the recorder reads the first account before it records anything and refuses any other seed. With Ledger Live closed and the Ledger unlocked in the Ethereum app, blind signing off:

```bash
ELECTRON_RUN_AS_NODE=1 npx electron scripts/ledger-record.js --model <nanoSP|nanoX|stax|flex|nanoS> --out ledger-devices-<model>.json
```

It asks for the firmware version (or takes `--firmware <version>`), then says what to do on the device at each step: transactions, a message, typed data field by field, the name-edge cases, adding an account, a rejection, a contract call with blind signing off and then on, an unplug, and a cancel while the old prompt shows; on a Nano S, only the hash-only cases. Each step's APDUs are main's own stream (the core's, by the joint contract), or the reference's for F-2's non-ASCII names; each exchange is timed (R3), and an answer held until the user goes on is marked (R2). The file is written after every step, never over an existing one. `scripts/ledger-record.test.js` runs it whole against the fake node-hid.

**The gates against the real core** (the LDG-3 plan's PR 12). Main's Ledger paths, end to end through the freedom-cored the build pins, main's relay and its HID layer (the hosts in-process, over `test/helpers/fake-node-hid.js`), with a Ledger answering from freedom-core's `vectors/ledger.json` (`test/helpers/ledger-reference-device.js`: each APDU gets the answer the reference's device gave that very APDU, so a byte of the core's stream the recording doesn't hold fails the case):

- `src/main/wallet/ledger/ledger-gates.integration.test.js`: discovery with records; adding an account; `sign.transaction` type 0 and type 2, `sign.message` and `sign.typed_data`, each result the reference's byte for byte; the hash-only flow with main's own warning (nothing more reaches the device until the notice is on screen; a notice in a hidden window gives `LEDGER_UNKNOWN`); a rejection on the device; Cancel and Reject while the device waits; main's 15 s and 5-minute deadlines; and an unplug.
- `src/main/x402/sign-flow-ledger.integration.test.js`: an x402 payment the panel approved, from the detector to the header, with main's rebuild checked before the device and `x402.settle { reservation, typed_data }` through the relay.
- `src/main/core/ledger-relay.integration.test.js` and `src/main/wallet/ledger/core-accounts.integration.test.js`: each form of the relay's answer, and discovery and adding as `core-accounts.js` sends them.

The core ends the connection (exit 76) on any reply of main's its strict reader doesn't take, so each case checks the core is still the process it started, and the last case of the gates shows that check catching a reply with one member too many. Main's deadlines are fired by the test while the device waits, never by the clock, so no case depends on timing. They need the binary and the Ledger vectors at CI's pin (freedom-core `a1585461`, the commit cored 0.47.0 was built from); CI's `e2e-desktop` job runs them on each OS.

```bash
node scripts/fetch-freedom-cored.js
FREEDOM_CORED_LEDGER_TEST=1 FREEDOM_CORE_LEDGER_VECTORS=../freedom-core/vectors \
  npx jest src/main/core/ledger-relay.integration.test.js \
    src/main/wallet/ledger/core-accounts.integration.test.js \
    src/main/wallet/ledger/ledger-gates.integration.test.js \
    src/main/x402/sign-flow-ledger.integration.test.js
```

**The device session** (the LDG-3 plan's §5, by hand) covers what no fake shows: R1's close during a read on each OS, R2's per-field wait, R3's time per APDU, R5, R9, unplugging, cancelling and the hash-only signature.

1. **Recordings,** with `scripts/ledger-record.js` above, on each model at hand (a Nano S Plus, a Nano X, a Stax or Flex, and a Nano S for the hash-only cases). Update the firmware and the Ethereum app in Ledger Live and note both versions, quit Ledger Live, reset the device and restore the public test phrase, then follow the recorder's prompts; on Linux, install Ledger's udev rules first. The files hold public keys, addresses and signatures of the public phrase only; they become freedom-core's `vectors/ledger-devices.json`, which the core replays.
2. **Manual checks,** in any build (your own seed is fine: nothing is sent), on each OS at hand:
   - M1: add an account and confirm its address on the device;
   - M2: a dApp's `personal_sign` and typed data;
   - M3: Reject in the panel while the device waits, then reject on the device; the next request works;
   - M4: Cancel in the send screen at the device's prompt; nothing is sent;
   - M5: unplug mid-signature, plug back in;
   - M6: leave a prompt for 5 minutes and see the timeout message;
   - M7: open Connect Hardware Wallet while a signature waits and see the busy message;
   - M8: Ledger Live open at the same time;
   - M9: on a Nano S, typed data: the two-hash warning appears before the device shows the hashes, and they match.

### Experimental Windows Agent workspace backend

On the Agent Windows branch, build the native workspace helpers on Windows with
`npm run build:windows-workspace`. This requires an installed MSVC C++ toolchain
and Rust 1.95 (the pinned source's toolchain); `FREEDOM_CARGO` can select an existing
Cargo executable. The build downloads checksum-pinned Codex sandbox source and
uses its locked dependencies. It builds only the sandbox adapter/setup/runner,
not the Codex agent CLI. Packaging runs this build hook automatically; this
experimental hook currently requires a native Windows host.

First use requires one-time administrator provisioning of Freedom's restricted
accounts and network rules. Workloads subsequently run without administrator
rights. Windows confines writes but permits broad reads. Strictly offline shell
commands are unavailable: ordinary commands require the existing direct-network
grant, exact command/directory for allow-once or broader conversation scope when
selected. Fixed built-in file operations use a separate internal helper path and
do not acquire an implicit network grant. The workspace approval explains these
differences from macOS/Linux. Missing helpers
or incomplete setup fail closed. MXC is not currently selected.

After setup, use a standard-user desktop session (or an existing interactive task
for that user) for the synthetic qualification scripts:

```powershell
node scripts/qualify-windows-workspace.js --root C:\freedom-test\qualification
$env:ELECTRON_RUN_AS_NODE = '1'
$env:NODE_ENV = 'test'
& .\node_modules\electron\dist\electron.exe scripts/qualify-windows-controller.js --root C:\freedom-test\qualification
```

To qualify an installed build instead of the development helpers in
`out/windows-workspace`, add `--runtime <install>\resources\windows-workspace`
to `qualify-windows-workspace.js` (for a per-user install, `<install>` is
`%LOCALAPPDATA%\Programs\freedom-browser`). Add `--home <dir>` if setup
provisioned a sandbox home other than the default
`%LOCALAPPDATA%\FreedomBrowser\Sandbox`. Both apply to every check, including
the opened-handle reads. `qualify-windows-controller.js` takes no `--runtime`; run
from a checkout, it uses `out/`.

The scripts retain their fixtures and JSONL results. This does not replace the
packaged-app, first-use UI and installer checks recorded in the Agent roadmap.

## Repository layout

| Directory       | Responsibility                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `src/main/`     | Electron main process: node lifecycles, protocol handlers, IPC, persistence, permissions, downloads, and updates |
| `src/renderer/` | Browser UI: tabs, navigation, menus, settings, internal pages, and dApp integration                              |
| `src/shared/`   | Constants and utilities shared by the main and renderer processes                                                |
| `test-e2e/`     | Playwright harness and live Electron tests                                                                       |
| `config/`       | Ant configuration, default bookmarks, and platform entitlements                                                  |
| `scripts/`      | Build, binary-download, smoke-test, and maintenance helpers                                                      |
| `assets/`       | Application icons and packaged assets                                                                            |

Protocol and privileged logic belongs in the main process. The renderer talks to it through the IPC channels defined in `src/shared/ipc-channels.js`. Read the [architecture boundaries](agent-playbooks/architecture-boundaries.md) before adding files under `src/main/` or `src/renderer/`, creating an IPC channel, or moving logic between processes.

## Common npm scripts

| Script                           | Description                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `npm start`                      | Launch Electron in development mode                                                |
| `npm run lint`                   | Run ESLint                                                                         |
| `npm test`                       | Run the Jest unit suite                                                            |
| `npm run test:coverage`          | Run Jest with coverage                                                             |
| `npm run test:e2e`               | Run the deterministic Playwright harness suite                                     |
| `npm run test:e2e:live`          | Run live node, protocol, and naming integration tests                              |
| `npm run test:e2e:packaged`      | Smoke-test a packaged build (`FREEDOM_E2E_EXECUTABLE`)                             |
| `npm run test:e2e:tor`           | Run the live Tor `.onion` integration test                                         |
| `npm run test:e2e:startup-smoke` | Launch with real nodes and fail if the main process blocks > 1 s in its first 90 s |
| `npm run check-binaries`         | Validate packaged native binary targets                                            |
| `npm run ant:download`           | Download the pinned Ant binary                                                     |
| `npm run ipfsd:download`         | Download the pinned freedom-ipfsd binary, the IPFS node                            |
| `npm run radicled:download`      | Download the pinned freedom-radicled binary, the Radicle node                      |
| `npm run colibrid:download`      | Download the pinned freedom-colibrid binary, Colibri's verifier                    |
| `npm run myotis:download`        | Download the pinned Myotis native addon                                            |
| `npm run tor:download`           | Build the Arti Tor binary for the current platform                                 |
| `npm run adblock:download`       | Download the packaged ad-blocking lists and scriptlet resources                    |
| `npm run ipfsd:smoke`            | Smoke-test the IPFS node on freedom-ipfsd and its retrieval path                   |

The scripts in `package.json` are the authoritative list. Destructive reset scripts remove local development data; inspect their targets before using them.

## Testing

### Unit tests

Run all Jest tests:

```bash
npm test
```

Most source modules have a neighboring `.test.js` file. At minimum, run the corresponding test whenever you modify a tested module. Run `npm run lint` after every code change.

The Radicle backend contract suite (`src/main/radicle-backend.contract.test.js`, freedom-core design 0008) reads a fixture repository through main's Radicle manager and `radicle-embedded.js` on the real freedom-radicled binary and checks every read against golden vectors (`test/fixtures/radicle-contract/`). The fixture and the vectors were recorded through the add-on before its removal, and are kept as they are. The suite is skipped unless `FREEDOM_RADICLED_PATH` names the binary:

```bash
npm run radicled:download
FREEDOM_RADICLED_PATH=freedom-radicled-bin/linux-x64/freedom-radicled npx jest src/main/radicle-backend.contract.test.js
```

The Colibri suites run on freedom-colibrid; see [Colibri's verifier](#colibris-verifier-freedom-colibrid) for what they need and for the gated live run.

### End-to-end tests

Playwright has four projects:

| Suite           | Command                     | Behavior                                                                                                       |
| --------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `harness`       | `npm run test:e2e`          | Launches Electron with deterministic Ant/IPFS/naming stubs; fast and network-independent                       |
| `live`          | `npm run test:e2e:live`     | Uses real nodes, protocols, and network resolution; requires downloaded binaries                               |
| `packaged`      | `npm run test:e2e:packaged` | Runs the release smoke checks (launch, version, persistence) against a built binary instead of the source tree |
| `packaged-live` | `npm run test:e2e:packaged` | Same built binary without the harness stubs: its bundled nodes really start and navigation really goes out     |

`npm run test:e2e:packaged` runs both packaged projects. They need `FREEDOM_E2E_EXECUTABLE` pointing at that binary and refuse to run without it; add `FREEDOM_E2E_NO_SANDBOX=1` on a headless machine. After `npm run build -- --linux --x64`, that is `FREEDOM_E2E_EXECUTABLE="$PWD/dist/linux-unpacked/freedom" FREEDOM_E2E_NO_SANDBOX=1 xvfb-run -a npm run test:e2e:packaged`; to run only the slow half, call Playwright directly with `npx playwright test --project packaged-live` (adding `--project` to the npm script would union with the two projects it already names). `packaged-live` uses the same per-test scratch data directories as `live`, and skips its Tor check (with the reason) on builds that bundle no Arti binary. Packaged builds ship with the `EnableNodeCliInspectArguments` fuse off, so both projects start the binary themselves with `--remote-debugging-port=0` and attach Playwright over CDP (`test-e2e/packaged-launch.js`) instead of through `_electron.launch`, which needs `--inspect`. Two consequences for packaged specs: there is no `electronApp.evaluate()` in the main process — read main-process facts through the harness's fixed `electronApp.appFacts()` / `electronApp.testOp()` operations instead — and the app only honours `--remote-debugging-port` when `FREEDOM_TEST_USER_DATA` names a scratch profile (`src/main/remote-debugging-gate.js`), which both fixture files always set. The harness itself (`FREEDOM_TEST_MODE=1`, `fixtures.js` only) is honoured by a packaged build only when that same launch also kept `--remote-debugging-port` — a valid port on a scratch `FREEDOM_TEST_USER_DATA` profile, exactly what the launcher passes; set on its own, the variable is ignored by a shipped build (`src/main/test-mode.js`, which also argues why this grants nothing the open debugging port does not already give). The release workflow runs both suites against every artifact it just built — the macOS `.dmg` and `-mac.zip`, the Linux x64/arm64 `.deb` and AppImage, the Windows installer and portable zip (see `agent-playbooks/release-process.md` §6).

All four suites use a temporary Electron `userData` directory and run sequentially. Every chrome window has its approvals panel, a page of the app of its own, so a fixture takes the chrome by its URL (`test-e2e/chrome-window.js`), never `firstWindow()` alone, and a spec decides a prompt in the panel through `test-e2e/approvals-fixtures.js` (`decideInPanel`, which waits out main's 500 ms input delay; `seedVault`/`vaultWallets` put a Ledger account in main's wallet list for the panel to show), not on the chrome's screens. No fixture hides the Electron window by default, because a hidden window starves Playwright's click/check actionability waits of animation frames and lets a click on chrome that has just appeared over a page land on the page instead (#479, #536). `FREEDOM_TEST_HIDE_WINDOW=1` still hides it, and every fixture that doesn't pin it passes the caller's environment through — the harness and `live` fixtures (`test-e2e/fixtures.js`, which the packaged specs share, and `test-e2e/live-fixtures.js`) and the profiles and Radicle fixtures (`test-e2e/profiles-fixtures.js`, `test-e2e/radicle-fixtures.js`) — so a run with it set is hidden in all of them: CI's Myotis resolver step (`.github/workflows/ci.yml`) exports it for `test-e2e/live/myotis-ens.spec.js`, which drives no clicks or checks. If a spec run under that variable starts flaking on actionability waits, unset it first. The onboarding, Safe, Safe-phone and remote-signing fixtures pin it to `0`, so an inherited value can't hide their windows. On Linux, run the suites under `xvfb-run -a` so the window lands on a virtual display. The full CI matrix covers the operating-system-specific and native-node checks that most contributors cannot reproduce locally. A pull request into `main` skips the macOS and Windows end-to-end jobs (`e2e-desktop`'s macOS/Windows legs, `e2e-agent`, `e2e-automation`) on its own CI run to save scarce macOS runners; the merge queue, pushes to `main` and release branches, and manual dispatches run them. Pull requests into `release/**` or `hotfix/**`, which have no merge queue, run them on their own CI run. Add the `full-ci` label to a pull request into `main`, then push or use "Re-run all jobs", to run them there too. Merge-queue, `main` and dispatch runs use project-owned Linux runners for most Linux jobs and Blacksmith's macOS runners for the macOS jobs (`e2e-agent`, `e2e-automation`, `e2e-desktop`'s macOS leg, `native-addons (mac-arm64)`), falling back to GitHub's macOS runners on a retry; `ci.yml` runs a pull request's own CI on GitHub-hosted runners. The release workflow's macOS smoke test (`smoke-mac-arm64`) runs on Blacksmith the same way, with the same fallback, while its signed `mac-arm64` build stays on GitHub's `macos-15`. See `release-process.md`, "The merge queue", for the details and the `MACOS_RUNNER` switch.

**Agent specs on Linux.** Playwright's Electron launcher adds `--password-store=basic` to every launch (and `--use-mock-keychain` on macOS). On Linux that leaves safeStorage on its hard-coded-key `basic_text` backend, which the app refuses for credentials, so the harness installs a mock credential store for exactly that case (`installLinuxMockCredentialStore` in `src/main/test-harness.js`), the Linux counterpart of the macOS mock keychain. The real-sandbox specs in `agent-sidebar.spec.js`, and `automation-runtime.spec.js` / `freedom-cli.spec.js`, which spawn Electron without `--no-sandbox`, additionally need what the `.deb` installs for users: `bwrap` (`sudo apt-get install bubblewrap`), the Linux workspace owner helper (`npm run build:linux-workspace-supervisor`, needs `/usr/bin/gcc`), and on Ubuntu 24.04 and later an AppArmor profile that lets the checkout's Electron binary create user namespaces. `.github/actions/linux-agent-sandbox/action.yml` sets up all three for the `e2e-agent-linux` and nightly `e2e-full` jobs; its profile step is the one to copy for a local run. Without them these specs fail with `The Bubblewrap executable is unavailable`, `Linux x64 workspace owner requires installed matching helper…`, or a Chromium SUID-sandbox abort.

`npm run test:e2e:startup-smoke` (`test-e2e/live/startup-responsiveness.spec.js`) is the check for a main-process freeze like #495: it starts the app with real nodes on a fresh profile (`npm run ant:download` first; `xvfb-run -a` on headless Linux), times back-to-back main-process round trips for 90 s, and fails if any exceeds 1 s or the watchdog logged a stall. `FREEDOM_STARTUP_SMOKE_SECONDS` and `FREEDOM_STARTUP_SMOKE_MAX_RTT_MS` override both numbers; the report and the run's `main.log` land in `test-results/`. It is opt-in: the spec skips unless `FREEDOM_STARTUP_SMOKE=1` (the npm script sets it), so a plain `npm run test:e2e:live` doesn't spend 90 s on it. It needs the network, so it runs nightly (`.github/workflows/startup-smoke.yml`, also dispatchable by hand), not on pull requests.

CI does not run the harness project wholesale: each `e2e-*` job in `.github/workflows/ci.yml` names its own list of specs. When you add a `test-e2e/*.spec.js`, add it to the job that fits its area. If it can't run in CI yet, add a `# e2e-not-in-ci: <spec> — <reason>` line to the list above those jobs, with the issue that tracks it. `scripts/ci/e2e-spec-coverage.test.js` fails the `test` job on a spec that is in neither place.

### Driving Freedom from your own scripts

To automate Freedom outside the Playwright suites, for example to test a site or a Swarm app with several users at once, start it on a scratch profile with a DevTools port and attach over the Chrome DevTools Protocol, as the packaged e2e projects do (`test-e2e/packaged-launch.js`):

```bash
FREEDOM_TEST_USER_DATA=/tmp/freedom-alice npm start -- --remote-debugging-port=9301
```

A packaged build accepts `--remote-debugging-port` only together with `FREEDOM_TEST_USER_DATA` (`src/main/remote-debugging-gate.js`).

- **The chrome's bridges are internal.** `window.electronAPI`, `window.identity`, `window.ant` and the other objects the chrome's preload exposes are Freedom's own IPC, not an automation API. They change without notice, and each serves only what the chrome needs: `window.ant.apiGet`, for example, answers only `/health`, `/peers` and `/topology`, the endpoints the Nodes menu reads. A script that reads them anyway gets the vault's state from `window.identity.getStatus()` (`hasVault`, `isUnlocked`).
- **Talk to the Swarm node directly.** `window.serviceRegistry.getRegistry()` gives the running node's address as `ant.api`. Call that HTTP API from the script itself, for example with Node's `fetch`, not from a page: the node allows no browser origin.
- **Several profiles at once.** A scratch profile runs its own node on `1633`. The next one finds that node and asks whether to use it or keep its own (see [Node Endpoints](configuration.md#node-endpoints)). The question has no timeout, so an unattended run stalls on it. Write the answer into each profile directory before its first launch:

  ```bash
  mkdir -p /tmp/freedom-bob
  echo '{"bee":{"choice":"managed"}}' > /tmp/freedom-bob/external-node-decisions.json
  ```

  With `managed`, a profile that finds another profile's node starts its own on the next free port. Read the port from `ant.api` as above.

## Logging and debugging

The main process uses `electron-log`:

| Environment               | Console             | File             |
| ------------------------- | ------------------- | ---------------- |
| Development (`npm start`) | `info` and above    | `info` and above |
| Packaged application      | `warn` and above    | `info` and above |
| `DEBUG=1`                 | `verbose` and above | `info` and above |

The log directory follows the Electron app name, which differs between a source run and a packaged app. On macOS, `npm start` runs as `Freedom Dev` and writes to `~/Library/Logs/Freedom Dev/`; the packaged app writes to `~/Library/Logs/Freedom/`. Other platforms use the standard `electron-log` location under the same app name.

Useful debugging surfaces:

- Open **Menu (☰) → Developer Tools** (or `F12`) for the current page's console and errors.
- Open **View → App Developer Tools** for Freedom's own renderer diagnostics, including navigation events.
- Inspect main-process output in the terminal.
- Use the webview context menu to open Chromium Developer Tools.
- Launch with `DEBUG=1 npm start` for verbose console logging.
- Launch with `FREEDOM_LOG_SYNC=1` when chasing a main-thread hang or a native crash. The log file is written asynchronously by default (#511). Every `warn` and `error` line is still on disk, after everything logged before it, by the time the call that logged it returns, but the `info` lines logged since the last warning can still be queued when the main thread wedges or the process is force-quit, SIGKILLed or segfaults, and never reach the file. This setting writes every line before the next statement runs, as before #511, at a main-thread cost per line.
- Search the log for `[main] event loop blocked`: the main process's watchdog (`src/main/event-loop-watchdog.js`) writes it when the main thread stalls for 1 s or more, naming any chain-data reads that were running (`chain-data: 100 eth_getLogs via colibri, 22675 ms`). Further stalls within 30 s are folded into one summary line, written once the 30 s pass or when the app quits. Fee quotes (`fee quote`) and transaction broadcasts (`eth_sendRawTransaction`) are named the same way as other chain-data reads; time the machine spends asleep is not reported.

## Development builds

Build an unpacked, unsigned application for the host platform with:

```bash
npm run build -- --mac --unsigned
```

Replace `--mac` with `--linux` or `--win` as appropriate. Native modules no longer need compiling for the target: `better-sqlite3` v13 ships prebuilt addons for every target we package (`darwin`/`linux`/`linuxmusl` x `x64`/`arm64`, plus `win32`), and each installer is built carrying only its own. Linux _distributables_ still use the Docker scripts, because the `.deb` and `.pacman` targets need a system `fpm` (`USE_SYSTEM_FPM=true`) and its Ruby toolchain running in a container of the target architecture, which also fetches the arch-matched Myotis addon and the `freedom-radicled` and `freedom-ipfsd` binaries:

```bash
npm run dist:linux:x64:docker
npm run dist:linux:arm64:docker
```

Windows builds ship freedom-radicled, the Radicle node, for x64 and ARM64 (ARM64 runs the x64 binary under emulation) and, since the `win` target gained an `arti-bin` `extraResources` entry, the bundled Tor (Arti) client as well. Arti is compiled for the host only, so a Windows package carries Tor only when `npm run tor:download` ran on a Windows machine (the release workflow builds it on the `windows-x64` runner); a cross-build from macOS or Linux produces a Windows package without it, and the app hides the Tor rows there. Windows ARM64 is not part of the release workflow, so no ARM64 build bundles Tor unless the same build step is run on an ARM64 Windows host. `npm run radicled:download` fetches freedom-radicled for every target, so a cross-build needs no staging step for it. Signed releases, notarization, artifact verification, and deployment are maintainer workflows documented in the [release playbook](agent-playbooks/release-process.md).

## Testing updates locally

To exercise the auto-updater against a local update server:

```bash
# Terminal 1: Start local update server
npm run serve:updates

# Terminal 2: Start app with updates enabled
npm run start:test-updater
```

`dev-app-update.yml` is gitignored, so a fresh checkout has none; create it in the repository root first. From a source checkout the updater reads it as its update config, so it needs at least:

```yaml
provider: generic
url: http://localhost:8765
updaterCacheDirName: freedom-browser-updater
```

`serve:updates` serves files from `dist/`, with one exception: a request for `/latest-mac.yml` is answered with `dev-app-update.yml` itself, not `dist/latest-mac.yml`. On macOS the same file is therefore also the update manifest, so add the `version`, `files`, `path` and `sha512` entries of the build you want to offer (copy them from that build's `dist/latest-mac.yml`); without the file every macOS check 404s. On Linux and Windows the manifest (`latest-linux.yml`, `latest.yml`) comes from `dist/` as built.

macOS (Squirrel.Mac) never installs an update into an unsigned app. To test the full download and install, run a signed, packaged build with `ENABLE_DEV_UPDATER` set. A packaged build keeps its shipped `app-update.yml` and only swaps the feed URL: `ENABLE_DEV_UPDATER=true` uses `http://localhost:8765` (the `serve:updates` server, so the `/latest-mac.yml` rule above applies), and `ENABLE_DEV_UPDATER=<http(s) URL>` uses any other generic feed, for example:

```bash
ENABLE_DEV_UPDATER=https://updates.example.org/test-feed /Applications/Freedom.app/Contents/MacOS/Freedom
```

Surrounding whitespace in the value is ignored. `0`, `false`, `no`, `off` (any case) or an empty value read the same as leaving the variable unset: the dev updater stays off. Any other value (a URL without `http://`/`https://`, one that doesn't parse) logs a warning, shown in the terminal and the log file, and falls back to `http://localhost:8765`.

### Local dictation runtime

Development startup and packaging build the offline whisper.cpp CLI from pinned
source. Install CMake 3.16+ and a C++ toolchain (Xcode command-line tools on macOS,
MSVC Build Tools on Windows, or a C++ compiler and Make on Linux). Run
`npm run build:dictation` to prepare it explicitly; set `CMAKE` to an executable
path if needed. The cached artifact is checked before requiring the compiler.
Users of packaged Freedom download only the optional speech model, and need none
of these tools. See [local dictation](agent-dictation.md#on-this-device) for pins,
privacy boundaries, and qualification.

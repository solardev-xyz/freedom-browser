# Changelog

All notable changes to Freedom will be documented in this file.

## [Unreleased]

### Added

- Tor windows: private windows that send every page through the bundled Tor client ([#473](https://github.com/solardev-xyz/freedom-browser/issues/473)):
  - File > New Tor Window, or `Cmd+Option+N` (`Alt+Shift+N` on Windows and Linux)
  - Pages don't load while Tor is disconnected, rather than going direct
  - Swarm, IPFS, Radicle and ENS names don't open there, as they'd bypass Tor
- Secure DNS ([#472](https://github.com/solardev-xyz/freedom-browser/issues/472)):
  - On by default with Quad9, falling back to your network's DNS
- Third-party cookie blocking ([#474](https://github.com/solardev-xyz/freedom-browser/issues/474)):
  - On by default, under Settings > Privacy and security > Cookies
- Passkeys with Touch ID on macOS ([#1417](https://github.com/solardev-xyz/freedom-browser/pull/1417)):
  - On Apple silicon and Macs with a T2 chip
- Screen sharing ([#951](https://github.com/solardev-xyz/freedom-browser/issues/951)):
  - Pick a tab, a window or the whole screen, each time a site asks
- Markdown pages ([#1035](https://github.com/solardev-xyz/freedom-browser/issues/1035)):
  - Files from the web, Swarm, IPFS and disk open in a reading style
  - [Web of Markdown](https://github.com/scripting/markdownWeb) titles, bylines and page links
- Sign-In with Ethereum over HTTP authentication ([#1152](https://github.com/solardev-xyz/freedom-browser/issues/1152)):
  - The wallet sidebar shows the site, the account and the exact message
- BIP-39 passphrase ("25th word") for recovery phrases ([#1038](https://github.com/solardev-xyz/freedom-browser/issues/1038))
- Custom derivation paths ([#1039](https://github.com/solardev-xyz/freedom-browser/issues/1039)):
  - Ledger Live, MetaMask and Legacy presets, or your own path
- Export and import of the wallet's account list, without keys ([#1037](https://github.com/solardev-xyz/freedom-browser/issues/1037))
- Storage of any size and duration ([#1257](https://github.com/solardev-xyz/freedom-browser/issues/1257)):
  - About 112 MB to 994 GB, for 1 to 3,650 days
- Site-funded storage ([#1405](https://github.com/solardev-xyz/freedom-browser/issues/1405)):
  - A storage provider adds storage it paid for, after asking you
- Batch overview on the storage screen ([#1406](https://github.com/solardev-xyz/freedom-browser/issues/1406)):
  - Who pays for each batch, with a warning before one expires
- Saved IPFS pages load with IPFS switched off ([#30](https://github.com/solardev-xyz/freedom-browser/issues/30))
- Trackpad swipe back and forward on macOS, as in Safari and Chrome ([#980](https://github.com/solardev-xyz/freedom-browser/issues/980))
- Hide Toolbars ([#1418](https://github.com/solardev-xyz/freedom-browser/pull/1418)):
  - Keeps the page in a normal window, for recordings and streams
- Shared Swarm content with access control (ACT) ([#648](https://github.com/solardev-xyz/freedom-browser/issues/648)):
  - Sites open it with your consent for each publisher
- `window.swarm.publishSingleOwnerChunk` for chunks a site signed itself ([#647](https://github.com/solardev-xyz/freedom-browser/issues/647))
- A per-site encryption key in `window.swarm`, restored with your recovery phrase ([#991](https://github.com/solardev-xyz/freedom-browser/issues/991))
- Missed PSS messages for Swarm apps, with `history: true` ([#1157](https://github.com/solardev-xyz/freedom-browser/issues/1157))
- `swarm-manifest.json`, the Swarm provider standard's manifest name ([#1159](https://github.com/solardev-xyz/freedom-browser/issues/1159))
- Freedom Agent reads a site's own Markdown and llms.txt where offered ([#1128](https://github.com/solardev-xyz/freedom-browser/issues/1128))
- Claude Team and Enterprise subscriptions in Freedom Agent ([#986](https://github.com/solardev-xyz/freedom-browser/issues/986)):
  - Existing Claude connections need one reconnect
- "What can AI see?" guide, linked from Settings > AI ([#985](https://github.com/solardev-xyz/freedom-browser/issues/985))

### Changed

- `.onion` addresses wait for Tor to connect instead of failing ([#1248](https://github.com/solardev-xyz/freedom-browser/issues/1248)):
  - Tor starts if needed, after asking when a page links there
  - Never handed to your system's DNS while Tor is off
- Storage plans show Swarm's estimate of what a batch holds, such as 688 MB for Starter ([#1257](https://github.com/solardev-xyz/freedom-browser/issues/1257))
- Wallet setup shows one task per screen ([#1038](https://github.com/solardev-xyz/freedom-browser/issues/1038))
- Check for Updates opens Settings > About Freedom > Updates ([#918](https://github.com/solardev-xyz/freedom-browser/issues/918))
- A site's new publisher identity can be restored from your recovery phrase ([#1155](https://github.com/solardev-xyz/freedom-browser/issues/1155))
- `window.swarm.readFeedEntry` returns the latest entry's own bytes, as at an index ([#989](https://github.com/solardev-xyz/freedom-browser/issues/989))
- Unsubscribing in `window.swarm` always succeeds ([#1157](https://github.com/solardev-xyz/freedom-browser/issues/1157))

### Fixed

- Signing in to Google no longer ends on "This browser or app may not be secure" ([#1326](https://github.com/solardev-xyz/freedom-browser/issues/1326))
- ENS names no longer fail with "RPC servers disagreed" when one public RPC can't answer ([#1543](https://github.com/solardev-xyz/freedom-browser/issues/1543))
- Myotis syncs again after its checkpoint goes stale, and keeps retrying if the proof it gets is incomplete ([#1541](https://github.com/solardev-xyz/freedom-browser/issues/1541))
- Finding your existing Swarm storage takes seconds again, not most of an hour ([#596](https://github.com/solardev-xyz/freedom-browser/issues/596)):
  - The full history comes from one Gnosis Chain server, unverified
- Buying or extending storage survives a dropped Gnosis Chain connection ([#992](https://github.com/solardev-xyz/freedom-browser/issues/992))
- Keep Longer no longer runs out of gas ([#1462](https://github.com/solardev-xyz/freedom-browser/pull/1462))
- Buy More Storage opens the plans, not a page that leads back ([#1257](https://github.com/solardev-xyz/freedom-browser/issues/1257))
- Make Bigger and Keep Longer show a price for every option ([#1587](https://github.com/solardev-xyz/freedom-browser/issues/1587))
- Swarm files stored with redundancy no longer stop downloading part-way ([#1174](https://github.com/solardev-xyz/freedom-browser/issues/1174))
- Files published to Swarm at some sizes read back whole ([#1174](https://github.com/solardev-xyz/freedom-browser/issues/1174)):
  - Republish one published before if its end reads back wrong
- Unfinished Safe transactions survive a damaged or unreadable file ([#1068](https://github.com/solardev-xyz/freedom-browser/issues/1068), thanks @GauravPatil2515!)
- Typed data a Ledger would receive garbled is refused with a clear message ([#1064](https://github.com/solardev-xyz/freedom-browser/issues/1064))
- The Send screen shows your current balance, not the one before your last payment ([#1585](https://github.com/solardev-xyz/freedom-browser/issues/1585))
- x402 payments above 1 USDC, or in tokens such as EURC, no longer fail after you approve them ([#1590](https://github.com/solardev-xyz/freedom-browser/issues/1590))
- An x402 auto-pay cap below 1 USDC is kept as typed instead of becoming 10 ([#1589](https://github.com/solardev-xyz/freedom-browser/issues/1589))
- The x402 payment card names the network, not its chain ID ([#1585](https://github.com/solardev-xyz/freedom-browser/issues/1585))
- Settled x402 payments show as settled on the Payments page, with a link to the transaction ([#1591](https://github.com/solardev-xyz/freedom-browser/issues/1591))
- The Payments page shows amounts paid in a chain's own coin, such as 0.1 ETH ([#1501](https://github.com/solardev-xyz/freedom-browser/pull/1501))
- The wallet sidebar's Unlock button no longer runs off the edge ([#1584](https://github.com/solardev-xyz/freedom-browser/issues/1584))
- Wallet screens on Windows and Linux leave out Touch ID ([#1585](https://github.com/solardev-xyz/freedom-browser/issues/1585))
- Wallet requests from a tab Agent controlled no longer open after its task ends ([#1115](https://github.com/solardev-xyz/freedom-browser/issues/1115))
- Freedom Agent registers and renews `.eth` names again since ENSv2, paying in USDC or DAI ([#1005](https://github.com/solardev-xyz/freedom-browser/issues/1005))
- Ollama models without tool support are flagged before an Agent chat starts ([#1240](https://github.com/solardev-xyz/freedom-browser/pull/1240))
- ChatGPT sign-in failures say why ([#1253](https://github.com/solardev-xyz/freedom-browser/pull/1253))
- Agent no longer reads a page before its own key press or click lands ([#1347](https://github.com/solardev-xyz/freedom-browser/issues/1347))
- Agent's scrolls move a just-loaded page on fast Macs ([#1531](https://github.com/solardev-xyz/freedom-browser/issues/1531))
- Agent's full view stays open as task tabs open and close ([#920](https://github.com/solardev-xyz/freedom-browser/issues/920))
- Agent's Workspace stays above the composer in short chats ([#995](https://github.com/solardev-xyz/freedom-browser/pull/995))
- The floating Agent panel's model menu shows the whole list ([#1495](https://github.com/solardev-xyz/freedom-browser/issues/1495))
- Agent tasks on Windows no longer fail to write files when several start at once ([#1144](https://github.com/solardev-xyz/freedom-browser/issues/1144))
- Swarm apps' point-to-point messages reach the bundled node ([#1062](https://github.com/solardev-xyz/freedom-browser/issues/1062))
- `window.swarm.publishFiles` keeps folder structure on Windows ([#1052](https://github.com/solardev-xyz/freedom-browser/issues/1052))
- A feed write at an explicit index no longer overwrites an entry the node failed to fetch ([#1054](https://github.com/solardev-xyz/freedom-browser/issues/1054))
- Feed names such as `toString` create real feeds ([#1327](https://github.com/solardev-xyz/freedom-browser/issues/1327), also @GauravPatil2515)
- Swarm apps hear `connect` and `disconnect` in every open tab ([#1158](https://github.com/solardev-xyz/freedom-browser/issues/1158))
- `window.swarm` calls wait for a restarting Swarm node instead of failing ([#988](https://github.com/solardev-xyz/freedom-browser/issues/988))
- `HEAD` requests on `bzz://` pages report `Accept-Ranges: bytes` ([#169](https://github.com/solardev-xyz/freedom-browser/issues/169))
- A Radicle unseed request no longer times out while you decide ([#1001](https://github.com/solardev-xyz/freedom-browser/issues/1001), also @GauravPatil2515)
- Radicle seed requests with an invalid repository ID are refused without asking you ([#1585](https://github.com/solardev-xyz/freedom-browser/issues/1585))
- Re-creating your identity no longer leaves Ant and Radicle on different identities ([#958](https://github.com/solardev-xyz/freedom-browser/issues/958))
- A tab no longer keeps the previous site's icon ([#1131](https://github.com/solardev-xyz/freedom-browser/pull/1131))
- A tab no longer keeps loading after its Settings link switches to an open Settings tab ([#1493](https://github.com/solardev-xyz/freedom-browser/issues/1493))
- Right-clicking linked images, video and audio offers both link and media actions ([#979](https://github.com/solardev-xyz/freedom-browser/issues/979), also @GauravPatil2515)
- Addresses typed with a port, such as `localhost:8000`, open the page ([#1582](https://github.com/solardev-xyz/freedom-browser/issues/1582))
- F5 reloads the page on Windows and Linux ([#1585](https://github.com/solardev-xyz/freedom-browser/issues/1585))
- Swarm and IPFS sites on Linux reach ordinary web servers while Tor is on ([#1580](https://github.com/solardev-xyz/freedom-browser/issues/1580))
- Sidebar approval prompts show their intended hover and label colours ([#1198](https://github.com/solardev-xyz/freedom-browser/issues/1198))
- Linux systems too old for the IPFS node get a message saying so ([#350](https://github.com/solardev-xyz/freedom-browser/issues/350))
- Settings > Nodes refuses a `.onion` address for an external Swarm node ([#360](https://github.com/solardev-xyz/freedom-browser/issues/360))
- Settings > Nodes no longer always says the Swarm node is not running ([#1581](https://github.com/solardev-xyz/freedom-browser/issues/1581))
- Sending MAX of a network's own coin (ETH, xDAI) no longer fails with "Insufficient funds" ([#1608](https://github.com/solardev-xyz/freedom-browser/issues/1608))
- Storage bought for a few days no longer shows a day less than it has left, and shows hours under a week ([#1609](https://github.com/solardev-xyz/freedom-browser/issues/1609))
- A site's Swarm request with invalid parameters is refused without asking you first ([#1609](https://github.com/solardev-xyz/freedom-browser/issues/1609))
- The x402 payment card says correctly what paying more than a site's remaining allowance does to it ([#1609](https://github.com/solardev-xyz/freedom-browser/issues/1609))
- ENS names no longer land on the "Resolution not cross-checked" warning because built-in Ethereum servers refused to answer ([#1621](https://github.com/solardev-xyz/freedom-browser/issues/1621)):
  - Pocket Network, BlockTailor, Blockmachine, BlockPI and Sentio join PublicNode
  - Cloudflare, LlamaRPC, Merkle, Flashbots, 1RPC, Blast API and dRPC's keyless server are gone
- A site no longer gives up on a wallet request while its prompt is still open ([#1622](https://github.com/solardev-xyz/freedom-browser/issues/1622)):
  - The prompt closes when the site navigates away or its tab closes
- Filled buttons on multi-owner accounts, such as Activate, are readable in the light theme ([#1623](https://github.com/solardev-xyz/freedom-browser/issues/1623))
- The wallet's account menu closes on Escape and on a click in the page ([#1624](https://github.com/solardev-xyz/freedom-browser/issues/1624))
- The Multi-Owner Account form has a gap between the owner list and the name field ([#1624](https://github.com/solardev-xyz/freedom-browser/issues/1624))

### Security

- Locking the vault stops all use of its keys, not only wallet signing ([#932](https://github.com/solardev-xyz/freedom-browser/issues/932))
- Repeated wrong vault passwords pause further attempts, for up to a minute ([#960](https://github.com/solardev-xyz/freedom-browser/issues/960))
- The vault file is replaced safely and readable only by your account ([#937](https://github.com/solardev-xyz/freedom-browser/issues/937))
- Node keys and the Touch ID credential are readable only by your account on macOS and Linux ([#942](https://github.com/solardev-xyz/freedom-browser/issues/942)):
  - The Swarm node's keystore password moves to the system keychain
  - Going back to 0.8.8 or earlier then stops its Swarm node from starting
- RPC provider API keys are saved readable only by your account ([#944](https://github.com/solardev-xyz/freedom-browser/issues/944))
- Malformed or empty `personal_sign` messages are refused before signing ([#1329](https://github.com/solardev-xyz/freedom-browser/issues/1329), also @GauravPatil2515)
- Ledger signatures are checked against your account and the request ([#1063](https://github.com/solardev-xyz/freedom-browser/issues/1063))
- Adding a Ledger account checks its address on the Ledger ([#1065](https://github.com/solardev-xyz/freedom-browser/issues/1065)):
  - Only checked Ledger and phone accounts can own a new Safe
- Adding a phone account has the phone sign a check as that account ([#1078](https://github.com/solardev-xyz/freedom-browser/issues/1078))
- A new Safe's address no longer rests on a single RPC answer ([#1066](https://github.com/solardev-xyz/freedom-browser/issues/1066))
- dApp transactions and signatures use the network the page was told ([#935](https://github.com/solardev-xyz/freedom-browser/issues/935))
- Automatic x402 payments need fresh approval once Agent takes over the tab ([#1044](https://github.com/solardev-xyz/freedom-browser/issues/1044))
- Chain reads Colibri didn't prove are no longer marked verified ([#1048](https://github.com/solardev-xyz/freedom-browser/pull/1048)):
  - Gas prices, contract calls and past-block reads use your RPC servers
- Reads no longer fall back to Colibri's built-in public servers when its prover is down ([#1059](https://github.com/solardev-xyz/freedom-browser/issues/1059))
- Private windows leave no record on disk of the contracts their pages read ([#1058](https://github.com/solardev-xyz/freedom-browser/issues/1058))
- RPC answers count as verified only when distinct providers agree ([#1094](https://github.com/solardev-xyz/freedom-browser/issues/1094)):
  - Two hostnames for one remote node still count as two
- A public server can't forge a verified ENS, WNS or GNS address or primary name ([#1076](https://github.com/solardev-xyz/freedom-browser/issues/1076))
- A crafted name can't make Freedom drop honest ENS endpoints ([#811](https://github.com/solardev-xyz/freedom-browser/issues/811))
- ENS answers are verified only when enough sources agree, even after some fail ([#813](https://github.com/solardev-xyz/freedom-browser/issues/813))
- An `ipfs://` address with an encoded `..` can't load other content under its origin ([#814](https://github.com/solardev-xyz/freedom-browser/issues/814))
- Sites sharing a Swarm publisher identity can't write each other's feeds ([#949](https://github.com/solardev-xyz/freedom-browser/issues/949))
- `window.swarm` feed reads count against the page's read budget ([#1051](https://github.com/solardev-xyz/freedom-browser/issues/1051))
- `window.swarm` feed writes are refused above 10 MiB ([#1053](https://github.com/solardev-xyz/freedom-browser/issues/1053))
- Malicious peers and crafted content can't crash the Swarm node or cash one payment twice ([#1426](https://github.com/solardev-xyz/freedom-browser/issues/1426))
- Storage purchases and credit top-ups never swap more xDAI than quoted ([#1426](https://github.com/solardev-xyz/freedom-browser/issues/1426))
- Sites with Radicle signing access ask before each write they publish as you ([#940](https://github.com/solardev-xyz/freedom-browser/issues/940))
- Private windows can't seed, sync or write to Radicle ([#953](https://github.com/solardev-xyz/freedom-browser/issues/953))
- Web pages can't tell whether your Radicle node holds a private repository ([#956](https://github.com/solardev-xyz/freedom-browser/issues/956))
- A page can't tie up the Radicle node with unlimited `rad:` reads ([#947](https://github.com/solardev-xyz/freedom-browser/issues/947))
- Radicle errors no longer show sites where your Radicle data is on disk ([#1050](https://github.com/solardev-xyz/freedom-browser/issues/1050))
- Packaged builds load only the Radicle add-on they ship ([#952](https://github.com/solardev-xyz/freedom-browser/issues/952))
- Updated bundled nodes:
  - [Ant](https://github.com/freedom-hq/ant) 0.5.77 to 0.5.81
  - [Arti](https://gitlab.torproject.org/tpo/core/arti) 2.7.0 to 2.9.0
  - [Myotis](https://github.com/VesperBats/myotis) 0.1.18 to 0.1.25
- Updated runtime dependencies:
  - Electron 45.2.1 to 45.8.2 (Chromium 156.0.8078.75 to 156.0.8078.159, Node 24.22.1 to 24.24.0)
  - `@corpus-core/colibri-stateless` 3.0.3 to 3.2.5
  - `@earendil-works/pi-coding-agent` 1.0.2 to 1.12.0
  - `@ensdomains/content-hash` 3.1.1 to 3.2.1
  - `@ethersphere/bee-js` 13.2.0 to 14.0.0
  - `@ledgerhq/hw-app-eth` 7.11.1 to 7.15.0
  - `@phala/dcap-qvl` 0.6.5 to 0.7.5
  - `@safe-global/protocol-kit` 8.0.11 to 9.0.0
  - `@scure/bip39` 2.4.0 to 2.5.0
  - `@x402/core` 2.29.0 to 2.35.0
  - `@x402/evm` 2.29.0 to 2.35.0
  - `better-sqlite3` 13.0.3 to 13.2.0
  - `cross-spawn` 7.0.6 to 7.1.2
  - `ethers` 6.17.0 to 6.18.0
  - `micro-key-producer` 0.10.2 to 0.11.0
  - `pdfjs-dist` 6.3.289 to 6.5.438
  - `semver` 7.8.5 to 7.8.6, also in the updater and Ledger code that used 7.7
  - `ws` 8.22.0 to 8.23.4

## [0.8.8] - 2026-10-31 "Goa"

### Added

- Freedom Agent, an AI assistant that researches, builds dweb projects and steers the browser ([#457](https://github.com/solardev-xyz/freedom-browser/pull/457)):
  - Operates pages, tabs, uploads and downloads, and sites' WebMCP tools
  - Starts and stops the Swarm, IPFS, Radicle, Tor and Myotis nodes
  - Sends funds and publishes to Swarm after your approval
  - Registers and renews `.eth`, `.wei` and `.gwei` names
  - Writes and runs code in sandboxed environments
  - Dictation, also on-device with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 1.9.5
  - Support for: Ollama, OpenAI-compatible servers, NEAR AI, Venice, OpenRouter, OpenAI, Anthropic, xAI, Meta, ChatGPT, Claude and Meta Muse
  - Requests go straight to your provider, with no Freedom server in between
  - Each chat lists where requests went, and which were encrypted or verified
  - Off by default, under Settings > AI
- Open without gateway for eth.limo, eth.link and bzz.link pages ([#70](https://github.com/solardev-xyz/freedom-browser/issues/70)):
  - Offered from a pill in the address bar
  - Set as the default under Settings > Networks > Name Resolution
- History menu with Recently Closed and Recently Visited ([#584](https://github.com/solardev-xyz/freedom-browser/issues/584))
- `Cmd+1` to `Cmd+9` tab shortcuts, `Ctrl` on Windows and Linux ([#717](https://github.com/solardev-xyz/freedom-browser/issues/717))
- `Cmd+Enter` to publish text in `freedom://publish` ([#720](https://github.com/solardev-xyz/freedom-browser/issues/720))
- `swarm_readData` in `window.swarm`, to read a whole upload by its reference ([#722](https://github.com/solardev-xyz/freedom-browser/issues/722))

### Changed

- Full screen hides the tabs, toolbars and sidebar ([#78](https://github.com/solardev-xyz/freedom-browser/issues/78))
- Default bookmarks feature Swarm apps such as freemap.eth and swarm.eth ([#120](https://github.com/solardev-xyz/freedom-browser/issues/120)):
  - A bookmarks bar you have changed keeps its own list
- Publishing to Swarm and paid uploads finish sooner ([#830](https://github.com/solardev-xyz/freedom-browser/pull/830))
- Node versions in the Nodes menu drop the "v" prefix ([#612](https://github.com/solardev-xyz/freedom-browser/issues/612))

### Fixed

- Tor connects on Windows ([#925](https://github.com/solardev-xyz/freedom-browser/issues/925))
- Ethereum transactions no longer stall at the base fee and get dropped ([#749](https://github.com/solardev-xyz/freedom-browser/issues/749))
- A pending Ethereum transaction no longer fails wallet and page reads beside it ([#750](https://github.com/solardev-xyz/freedom-browser/issues/750))
- A valid ENS name no longer shows as not found when public RPCs fail ([#656](https://github.com/solardev-xyz/freedom-browser/pull/656))
- Buying storage no longer reports "failed" after a successful swap ([#614](https://github.com/solardev-xyz/freedom-browser/issues/614))
- The Swarm card in the wallet's Nodes tab shows the node wallet's real balance ([#928](https://github.com/solardev-xyz/freedom-browser/issues/928))
- The first scan of a used Swarm node wallet takes seconds again, not an hour ([#600](https://github.com/solardev-xyz/freedom-browser/pull/600))
- The Swarm node no longer grows by several GB of memory past a 512 MB cache ([#615](https://github.com/solardev-xyz/freedom-browser/issues/615))
- The Swarm error page says why content didn't load ([#618](https://github.com/solardev-xyz/freedom-browser/issues/618)):
  - "Page not found" within seconds for a missing page in a site
  - Content not on the network yet is retried, with a countdown
- Pages inside some Swarm sites load on a fresh node ([#623](https://github.com/solardev-xyz/freedom-browser/pull/623))
- Live streams on Swarm keep playing ([#727](https://github.com/solardev-xyz/freedom-browser/pull/727))
- Swarm feed reads and writes at an empty index no longer fail now and then ([#619](https://github.com/solardev-xyz/freedom-browser/pull/619))
- Apps see `window.swarm` and `window.radicle` from their first script ([#683](https://github.com/solardev-xyz/freedom-browser/issues/683))
- IPFS sites no longer fail when one routing service is unreachable ([#700](https://github.com/solardev-xyz/freedom-browser/issues/700))
- A `bzz://` or `ipfs://` address Freedom can't open is no longer sent to the search engine ([#621](https://github.com/solardev-xyz/freedom-browser/issues/621))
- Sites can save to a file you picked in their save dialog ([#671](https://github.com/solardev-xyz/freedom-browser/issues/671)):
  - System folders and your home folder itself stay refused
  - Listed under the site's permissions until you quit
- Dark sites such as x.com fill the window with their own background ([#923](https://github.com/solardev-xyz/freedom-browser/issues/923))
- The page context menu opens at the cursor on a zoomed page ([#731](https://github.com/solardev-xyz/freedom-browser/issues/731))
- Links opened from another app or the command line open in a new tab ([#597](https://github.com/solardev-xyz/freedom-browser/issues/597))
- Switching to an open profile on GNOME (Wayland) brings its window forward ([#142](https://github.com/solardev-xyz/freedom-browser/issues/142))
- A `--profile-dir` profile asks before using a Swarm node on port 1633 ([#218](https://github.com/solardev-xyz/freedom-browser/issues/218))
- The Nodes menu says when Tor is turned off for the profile ([#377](https://github.com/solardev-xyz/freedom-browser/issues/377))
- Myotis no longer times out during a busy startup ([#457](https://github.com/solardev-xyz/freedom-browser/pull/457))
- Ad blocking uses a Freedom update's newer bundled filter lists ([#643](https://github.com/solardev-xyz/freedom-browser/pull/643))
- Set Up Publishing works on a profile with no identity yet ([#719](https://github.com/solardev-xyz/freedom-browser/issues/719))
- The Storage screen shows a spinner, not a blank page, while batches load ([#595](https://github.com/solardev-xyz/freedom-browser/issues/595))
- Settings > About Freedom no longer shows "Last checked" during an update ([#594](https://github.com/solardev-xyz/freedom-browser/issues/594))
- Internal pages look and behave more like each other ([#606](https://github.com/solardev-xyz/freedom-browser/issues/606))
- A private window's menus and prompts stay readable in the light theme ([#609](https://github.com/solardev-xyz/freedom-browser/issues/609))
- Addresses and hashes use a fixed-width font on macOS instead of Times ([#616](https://github.com/solardev-xyz/freedom-browser/issues/616))
- Download cards stay readable beside an open wallet ([#457](https://github.com/solardev-xyz/freedom-browser/pull/457))
- Upgrades from before 0.8.0 delete the old Kubo IPFS data, up to several GB ([#101](https://github.com/solardev-xyz/freedom-browser/issues/101))
- Smaller downloads and installs ([#576](https://github.com/solardev-xyz/freedom-browser/issues/576))

### Security

- Websites see a plain Chrome User-Agent, not one naming Freedom and its version ([#471](https://github.com/solardev-xyz/freedom-browser/issues/471))
- A dApp in a background tab can't act under the site in the visible tab ([#764](https://github.com/solardev-xyz/freedom-browser/issues/764)):
  - Approval prompts name the site that is asking
- A background tab can no longer load a dweb page into the tab you are viewing ([#969](https://github.com/solardev-xyz/freedom-browser/issues/969))
- A dApp can't swap the request on an open wallet prompt ([#807](https://github.com/solardev-xyz/freedom-browser/issues/807))
- A page opened during a connect prompt doesn't get the previous page's account ([#808](https://github.com/solardev-xyz/freedom-browser/issues/808))
- A look-alike ENS primary name gets the untrusted-name warning on a send ([#756](https://github.com/solardev-xyz/freedom-browser/pull/756))
- `.onion` addresses no longer fall back to your normal DNS after Tor restarts ([#809](https://github.com/solardev-xyz/freedom-browser/issues/809))
- Pages can't make Freedom look up hostnames with DNS prefetch hints ([#457](https://github.com/solardev-xyz/freedom-browser/pull/457)):
  - Reasoning: these lookups skipped the proxy, so a hostname could leak data
- The Publish page uploads only files you chose in the file picker ([#660](https://github.com/solardev-xyz/freedom-browser/issues/660)):
  - Windows device names and paths Windows would silently alter are refused
- Radicle seeds can't inject markup into the repository browser ([#661](https://github.com/solardev-xyz/freedom-browser/issues/661)):
  - Its Content Security Policy blocks injected frames and styles
- Local Radicle data is served only to Freedom's own repository viewer ([#662](https://github.com/solardev-xyz/freedom-browser/issues/662))
- GitHub import refuses `.` and `..` as a repository name ([#636](https://github.com/solardev-xyz/freedom-browser/issues/636))
- dApps no longer see the proof server's address in a failed chain read ([#681](https://github.com/solardev-xyz/freedom-browser/issues/681))
- A malicious Ethereum peer can't forge Myotis's verified balances, nonces or contract state ([#725](https://github.com/solardev-xyz/freedom-browser/pull/725))
- Malicious peers and uploads can no longer disrupt the Swarm node ([#729](https://github.com/solardev-xyz/freedom-browser/pull/729)):
  - A crafted upload can't freeze it
  - Forged copies of a page are rejected
  - Made-up peer addresses or stalled transfers can't fill its memory
  - A damaged stamp file or cheque record no longer stops it or resets cheques
- A malicious IPFS provider can't exhaust Freedom's memory ([#659](https://github.com/solardev-xyz/freedom-browser/issues/659)):
  - Seven further advisories fixed in the IPFS node's dependencies
- Release builds pin CI actions to exact commits and restore no npm cache ([#639](https://github.com/solardev-xyz/freedom-browser/pull/639))
- Updated bundled nodes:
  - [Ant](https://github.com/freedom-hq/ant) 0.5.61 to 0.5.77
  - [freedom-ipfs](https://github.com/solardev-xyz/freedom-ipfs) 0.4.5 to 0.4.6
  - [Myotis](https://github.com/biafra23/myotis) 0.1.14 to 0.1.18
- Updated runtime dependencies:
  - Electron 44.7.0 to 45.2.1 (Chromium 152.0.7977.130 to 156.0.8078.75, Node 24.21.0 to 24.22.1)
  - `@corpus-core/colibri-stateless` 3.0.2 to 3.0.3
  - `@ethersphere/bee-js` 13.1.0 to 13.2.0
  - `@ghostery/adblocker` 2.18.2 to 2.20.3
  - `@ledgerhq/hw-app-eth` 7.10.0 to 7.11.1
  - `@safe-global/protocol-kit` 8.0.7 to 8.0.11
  - `@x402/core` 2.28.0 to 2.29.0
  - `@x402/evm` 2.28.0 to 2.29.0
  - `electron-updater` 6.8.9 to 6.8.11

## [0.8.7] - 2026-10-08

### Added

- Browsing credit for the Swarm node: pay peers for faster downloads and for uploads ([#488](https://github.com/solardev-xyz/freedom-browser/issues/488)):
  - In the wallet's Nodes tab, with credit left and recent spend
  - Top up in xDAI, or switch paying peers off
- Swarm cache size and Clear cache under Settings > Nodes ([#579](https://github.com/solardev-xyz/freedom-browser/issues/579))
- Pop-up blocker ([#442](https://github.com/solardev-xyz/freedom-browser/issues/442)):
  - One new tab per click or key press
  - Address-bar icon to open a blocked pop-up or allow the site
- Update progress in the browser menu and under Settings > About Freedom ([#87](https://github.com/solardev-xyz/freedom-browser/issues/87))
- Myotis warns when a network upgrade needs a newer Freedom ([#586](https://github.com/solardev-xyz/freedom-browser/issues/586))

### Changed

- Publishing on Swarm takes one xDAI payment to your node ([#459](https://github.com/solardev-xyz/freedom-browser/pull/459)):
  - Plans and upgrades priced in xDAI, paid from any wallet
  - New storage is immutable: once full, it takes no more uploads
- Settings regrouped into ten sections, in Chrome's order ([#551](https://github.com/solardev-xyz/freedom-browser/pull/551)):
  - Ad Blocking and Site Permissions under Privacy and security
  - Chains, RPC Providers and Name Resolution under Networks
  - Experimental renamed Advanced
- Network sources named in plain words, with the technical name under Advanced ([#549](https://github.com/solardev-xyz/freedom-browser/pull/549))
- The first profile can be deleted once another profile exists ([#124](https://github.com/solardev-xyz/freedom-browser/issues/124))
- The Swarm node reads chain data through Freedom's chain sources instead of a single RPC ([#419](https://github.com/solardev-xyz/freedom-browser/pull/419)):
  - A custom Gnosis Chain setup needs at least two RPC endpoints
  - Blockscout sees the node's wallet address
- Video and other large files on Swarm start playing sooner ([#501](https://github.com/solardev-xyz/freedom-browser/pull/501))

### Removed

- Ankr from the default Ethereum and Gnosis Chain RPCs, as it now requires an API key ([#484](https://github.com/solardev-xyz/freedom-browser/issues/484))

### Fixed

- Fewer stalls that freeze every window ([#503](https://github.com/solardev-xyz/freedom-browser/issues/503)):
  - Proof checks, `web3://` apps, Radicle files and browsing history
  - Ad blocking, the IPFS node, Swarm messaging, profiles and Bee-era upgrades
- Sending a transaction no longer closes the browser while it confirms ([#453](https://github.com/solardev-xyz/freedom-browser/issues/453))
- Links such as `magnet:` and `mailto:` offer to open their app ([#406](https://github.com/solardev-xyz/freedom-browser/issues/406))
- YouTube video ads are blocked with ad blocking on ([#410](https://github.com/solardev-xyz/freedom-browser/issues/410))
- A page that closes itself closes its tab ([#580](https://github.com/solardev-xyz/freedom-browser/issues/580))
- A local `file://` page can be bookmarked ([#555](https://github.com/solardev-xyz/freedom-browser/issues/555))
- Remapped shortcuts no longer fire twice on German and other non-US keyboards ([#205](https://github.com/solardev-xyz/freedom-browser/issues/205)):
  - A conflicting saved shortcut resets with a notice
- The Windows tab strip no longer starts behind an empty gap ([#408](https://github.com/solardev-xyz/freedom-browser/issues/408))
- A private window's address bar, find bar and bookmark fields stay readable in the light theme ([#605](https://github.com/solardev-xyz/freedom-browser/issues/605))
- Tor, Radicle, Ant and Myotis start on Windows 11 without the Visual C++ Redistributable ([#563](https://github.com/solardev-xyz/freedom-browser/issues/563))
- The Linux AppImage starts on Ubuntu 24.04 without `libfuse2`, and is 18 MB smaller ([#564](https://github.com/solardev-xyz/freedom-browser/issues/564))
- On Wayland, Freedom's windows group under its launcher icon ([#470](https://github.com/solardev-xyz/freedom-browser/pull/470))
- Tor starts on Macs without Homebrew's xz ([#460](https://github.com/solardev-xyz/freedom-browser/pull/460))
- Offchain ENS names with a `.onion` gateway resolve over Tor ([#359](https://github.com/solardev-xyz/freedom-browser/issues/359))
- Names with an offchain answer near the 4 MB limit keep resolving ([#478](https://github.com/solardev-xyz/freedom-browser/issues/478))
- A log query matching too many logs fails with an error instead of a shortened answer ([#496](https://github.com/solardev-xyz/freedom-browser/issues/496))
- The Nodes menu shows peers and bandwidth again for an external IPFS node ([#417](https://github.com/solardev-xyz/freedom-browser/issues/417))
- Myotis answers verified reads within seconds of a cold start or recovery ([#389](https://github.com/solardev-xyz/freedom-browser/issues/389))
- Myotis sync recovery keeps retrying through brief checkpoint outages, with Retry sync ([#413](https://github.com/solardev-xyz/freedom-browser/issues/413))
- Myotis no longer stays stuck after Freedom quits unexpectedly ([#418](https://github.com/solardev-xyz/freedom-browser/issues/418))
- Myotis gas estimates use every transaction field, and a refused transaction shows as not sent ([#557](https://github.com/solardev-xyz/freedom-browser/pull/557))
- A `bzz://` address of raw data, such as a video segment, loads ([#477](https://github.com/solardev-xyz/freedom-browser/pull/477))
- A `bzz://` address whose data isn't on Swarm fails sooner ([#482](https://github.com/solardev-xyz/freedom-browser/pull/482))
- Swarm video no longer cuts off when loaded right after the node starts ([#487](https://github.com/solardev-xyz/freedom-browser/pull/487))
- Swarm content loads within about half a minute of waking from sleep, not 15 minutes ([#501](https://github.com/solardev-xyz/freedom-browser/pull/501))
- Large Swarm uploads no longer drop thousands of peer connections ([#501](https://github.com/solardev-xyz/freedom-browser/pull/501))
- The Swarm node no longer dials peers' private network addresses ([#456](https://github.com/solardev-xyz/freedom-browser/pull/456))

### Security

- Web pages can no longer use your Swarm node's local API, which could spend its funds ([#428](https://github.com/solardev-xyz/freedom-browser/issues/428)):
  - dApps using `localhost:1633` must switch to `window.swarm`
- `bzz://` pages can't upload or control the node ([#429](https://github.com/solardev-xyz/freedom-browser/issues/429))
- The wallet signs only the exact transaction or message you approved ([#434](https://github.com/solardev-xyz/freedom-browser/issues/434)):
  - Touch ID keeps the vault password out of the browser window
- A hijacked page can't reach wallet, identity, permission or publishing functions ([#420](https://github.com/solardev-xyz/freedom-browser/pull/420))
- Site-supplied titles, filenames and payment details show only as text on internal pages ([#432](https://github.com/solardev-xyz/freedom-browser/issues/432))
- Packaged builds ignore debugging flags and load only their own app code ([#425](https://github.com/solardev-xyz/freedom-browser/issues/425))
- Sites can't open network shares, directory servers or system settings panes ([#436](https://github.com/solardev-xyz/freedom-browser/issues/436))
- A site gets a TLS client certificate only if you pick one, never in a private window ([#437](https://github.com/solardev-xyz/freedom-browser/issues/437))
- macOS builds drop two code-signing exceptions ([#438](https://github.com/solardev-xyz/freedom-browser/issues/438))
- A permission prompt can be answered only from its own window ([#439](https://github.com/solardev-xyz/freedom-browser/issues/439))
- External Swarm and IPFS nodes can't set cookies on the pages they serve ([#439](https://github.com/solardev-xyz/freedom-browser/issues/439))
- Updated bundled nodes:
  - [Ant](https://github.com/freedom-hq/ant) 0.5.45 to 0.5.61
  - [Arti](https://gitlab.torproject.org/tpo/core/arti) 2.6.0 to 2.7.0
  - [freedom-ipfs](https://github.com/solardev-xyz/freedom-ipfs) 0.4.3 to 0.4.5
  - [libradicle](https://github.com/solardev-xyz/libradicle) 0.7.1 to 0.8.0
  - [Myotis](https://github.com/biafra23/myotis) 0.1.11 to 0.1.14
- Updated runtime dependencies:
  - Electron 44.4.5 to 44.7.0 (Chromium 152.0.7977.130 and Node 24.21.0, unchanged)
  - `@corpus-core/colibri-stateless` 3.0.0 to 3.0.2
  - `@ledgerhq/hw-app-eth` 7.8.19 to 7.10.0
  - `@x402/core` 2.27.0 to 2.28.0
  - `@x402/evm` 2.27.0 to 2.28.0

## [0.8.6] - 2026-09-23

### Added

- External IPFS node support ([#351](https://github.com/solardev-xyz/freedom-browser/pull/351), thanks @ivanmmurciaua!):
  - Under Settings > Nodes
  - Your own gateway, or one detected on the standard local port
- Myotis keeps syncing after its built-in checkpoint expires ([#353](https://github.com/solardev-xyz/freedom-browser/pull/353)):
  - A replacement needs agreeing independent sources and a local proof check
  - Progress, errors and Retry sync in the Nodes menu
- ENSv2 readiness ([#352](https://github.com/solardev-xyz/freedom-browser/pull/352)):
  - DNS names such as `gregskril.com` as wallet recipients
  - Offchain names with every Name Resolution method
  - Per-chain addresses on chains other than Ethereum
- Settings search ([#281](https://github.com/solardev-xyz/freedom-browser/issues/281)):
  - Field in the Settings sidebar that finds a setting by its label or description
  - Enter or a click opens the matching row
- Limit on repeated permission prompts ([#364](https://github.com/solardev-xyz/freedom-browser/issues/364)):
  - Three dismissals in a row block the site for the session, as in Chrome
  - Shown in the address-bar indicator, where Remove lifts it
- Arch Linux `.pacman` packages ([#367](https://github.com/solardev-xyz/freedom-browser/pull/367), thanks @jwahdatehagh!):
  - For x64 and arm64, next to the AppImage and deb
  - In-app updates, as with the deb

### Changed

- Myotis re-syncs from scratch once after updating to this release

### Fixed

- Opening a Chrome Web Store page no longer crashes Freedom ([#346](https://github.com/solardev-xyz/freedom-browser/issues/346))
- Quitting with the IPFS node running no longer crashes Freedom ([#345](https://github.com/solardev-xyz/freedom-browser/issues/345))
- Camera and microphone now work on macOS, and on sites like Google Meet that check before asking ([#363](https://github.com/solardev-xyz/freedom-browser/pull/363))
- Visiting a site no longer fetches its page a second time, without your cookies, to find its icon ([#75](https://github.com/solardev-xyz/freedom-browser/issues/75))
- `Ctrl+W` on Windows and Linux closes the active tab instead of the whole window ([#97](https://github.com/solardev-xyz/freedom-browser/issues/97))
- Removing a permission from the address-bar indicator no longer clears another window's session decisions ([#366](https://github.com/solardev-xyz/freedom-browser/issues/366))
- The trust, permission and Radicle popovers close along with the address-bar suggestions instead of staying over the page ([#67](https://github.com/solardev-xyz/freedom-browser/issues/67))
- The Nodes menu no longer shows a Tor version while Tor is off ([#349](https://github.com/solardev-xyz/freedom-browser/issues/349))
- A Swarm folder address without its trailing slash, or with a colon in its name, opens the folder ([#95](https://github.com/solardev-xyz/freedom-browser/issues/95))
- A Settings address naming a section that does not exist changes to the section shown ([#280](https://github.com/solardev-xyz/freedom-browser/issues/280))
- A Settings link to a single chain opens that chain, or says it is no longer configured ([#280](https://github.com/solardev-xyz/freedom-browser/issues/280))
- Small plain-text files on IPFS open in the tab instead of downloading ([#352](https://github.com/solardev-xyz/freedom-browser/pull/352))
- Myotis catches up on a fresh install instead of stalling, most often on Gnosis ([#200](https://github.com/solardev-xyz/freedom-browser/issues/200))
- A transient Gnosis RPC error no longer makes the Swarm node lose a paid postage batch or deploy a second chequebook ([#387](https://github.com/solardev-xyz/freedom-browser/pull/387))

### Security

- Back and Forward re-check an ENS name's verification instead of restoring the verdict from the first visit ([#86](https://github.com/solardev-xyz/freedom-browser/issues/86))
- Offchain ENS lookups reach only public HTTPS gateways, within time and size limits ([#352](https://github.com/solardev-xyz/freedom-browser/pull/352))
- Updated bundled nodes:
  - [Ant](https://github.com/freedom-hq/ant) 0.5.44 to 0.5.45
  - [Myotis](https://github.com/biafra23/myotis) 0.1.7 to 0.1.11
- Updated runtime dependencies:
  - Electron 44.3.0 to 44.4.5 (Chromium 152.0.7977.78 to 152.0.7977.130, Node 24.20.0 to 24.21.0)
  - `@corpus-core/colibri-stateless` 2.0.6 to 3.0.0
  - `@ethersphere/bee-js` 13.0.0 to 13.1.0
  - `@ledgerhq/hw-app-eth` 7.8.17 to 7.8.19
  - `@safe-global/protocol-kit` 8.0.6 to 8.0.7
  - `@x402/core` 2.25.0 to 2.27.0
  - `@x402/evm` 2.25.0 to 2.27.0

## [0.8.5] - 2026-09-10

### Added

- Ad and tracker blocking:
  - On by default
  - Settings > Ad Blocking with a per-site allowlist and live rule counts
  - Cookie-banner and annoyance filtering, off by default
  - Filter lists refresh over Swarm without an app update
- Find in page:
  - `Cmd/Ctrl+F`, or Edit > Find in Page
  - Per-tab overlay bar with a live match counter
  - `Enter` / `Shift+Enter` to cycle matches, `Esc` to close
- Download manager:
  - Covers every download source, including `bzz://` and `ipfs://` content
  - Shelf card with live progress and cancel; Open / Show in Folder on completion
  - `freedom://downloads` page with search, pause/resume, and Clear All
  - Reached from the browser menu, the application menu, the shelf's Full Download History row, or `Cmd/Ctrl+Shift+J`
  - "Ask where to save each file" toggle under Settings > Downloads
- Per-site permission prompts:
  - For camera, microphone, notifications, clipboard reading, location, and MIDI, replacing the previous silent denial
  - Prompt under the address bar with Allow / Block and "Remember for this site"
  - Remembered decisions per profile under Settings > Site Permissions, with per-site and remove-all revocation
  - Indicator icon in the address bar with quick revoke on sites holding granted permissions
- Private windows:
  - `Cmd/Ctrl+Shift+N`, or File > New Private Window
  - Ephemeral browsing on a per-window in-memory session with dark, badged chrome
  - No history, favicon-cache or autocomplete writes; cookies and site data end on close
  - Downloads leave the list on close and permission decisions are session-only; files stay on disk
  - Wallet and `window.ethereum` / `window.swarm` / `window.radicle` providers are unavailable; x402 payment interception is off
  - Start page listing what private windows do and do not protect
- Remappable keyboard shortcuts:
  - Under Settings > Shortcuts
  - Searchable list grouped by category; click a binding and press the new combination
  - Conflict warning with a one-click swap when a combination is already taken
  - Per-shortcut reset and a Restore defaults button; changes apply without a restart
- Page zoom (thanks @alexwbend!):
  - `Cmd/Ctrl` with `=`, `-` and `0`
  - Remappable like every other binding
- Web search:
  - Typed input that isn't a URL becomes a search
  - Search a text selection from the page context menu
  - DuckDuckGo, Google, Bing, Brave Search, Ecosia, Startpage or a custom engine under Settings > Search
- Audio indicator on tabs:
  - Shown on any tab playing sound
  - Click it, or use "Mute Tab" in the tab context menu, to mute and unmute
  - A muted tab stays muted across navigation
- Contract-hosted onchain apps:
  - On `web3://<address>[:<chainId>]/` — the app itself lives in the contract, not on a web server
  - Address-bar shield popover reporting the chain, block, contract and content hash behind the page
  - Unverified reads stop at a warning page you can pass once; disagreeing sources block the load
  - The wallet provider is pinned to the app's chain; a page cannot switch it
  - Reasoning: the page is a contract read, not a hosted file; the shield reports whether that read was verified
- Radicle repositories in the browser:
  - Browsable and writable — open a `rad:` URL the way you would a web page
  - `rad:` as a fetchable scheme, plus a consented `window.radicle` provider for issues, comments and patches
  - Seed-to-browse reports per-peer clone phases, with retry and cancellation
  - Repository view pinned to any commit id, with commit, branch and contributor counts
  - Nodes menu in the toolbar shows Radicle's connected peers, seeded repositories and addon version
- [Myotis](https://github.com/biafra23/myotis) 0.1.7, a peer-to-peer Ethereum and Gnosis light client:
  - An experimental verified source, off by default
  - Draggable read and verification order per chain under Settings > Chains, alongside Colibri and RPC
  - Reasoning: reads are proven against a chain head Myotis syncs from peers itself, rather than trusted from an endpoint
- `.tez` name resolution:
  - Read from the Tezos Domains contracts
  - Covers bare names and `ipfs://` / `ipns://` targets
- Encrypted messaging for Swarm apps:
  - Point-to-point messages and topic broadcast through `window.swarm`
  - Behind its own consent tier
- App manifests for Swarm apps:
  - A `freedom-manifest.json` an app ships alongside its content
  - Its permissions become one decision instead of a stream of prompts
- Three new wallet account types:
  - All three usable with the vault locked and across dApp signing and sends
  - Ledger hardware accounts, confirmed on the device, including x402 payments
  - Phone accounts over Open Lavatory: QR pairing, signing on the phone, including x402 payments
  - Safe multi-owner accounts on Gnosis, with a signing board owners sign in any order
- Tor for `.onion` addresses, through a bundled [Arti](https://gitlab.torproject.org/tpo/core/arti) 2.6.0 client:
  - Off by default under Settings > Experimental
  - Bundled in every macOS, Linux and Windows build
  - Clearnet traffic keeps connecting directly
  - Prompt to use a system Tor client, such as Tor Browser, instead of Arti
- Licence texts and third-party notices in every installed copy of Freedom

### Changed

- Radicle runs as an embedded [libradicle](https://github.com/solardev-xyz/libradicle) 0.7.1 addon instead of separate daemon, HTTP and CLI processes, and takes no local port
- Swarm peers count up from launch instead of sitting at 0 during startup
- Settings copy and controls:
  - Automatic Startup and Ethereum Name Resolution are now Startup and Name Resolution
  - Button labels drop the plus and arrow glyphs: Add chain, Add RPC, Manage profiles
  - Helper lines that restated their own row label are gone
- Installers are about 15 MB smaller: each build now ships only the `better-sqlite3` native addon for its own platform and architecture instead of all eight upstream prebuilds
- The Windows installer is named `Freedom-Setup-<version>.exe`, previously `Freedom Setup <version>.exe`
- Internal pages such as `freedom://history` and `freedom://settings` open in their own tab instead of taking over the page you are reading:
  - An empty new tab is still navigated in place

### Removed

- Adopting a system Radicle node found on its default port as an external node — the embedded Radicle node takes no local port, so there is nothing to adopt

### Fixed

- Save image as and Copy image work on images loaded from `bzz://`, `ipfs://` and `ipns://` pages
- A `bzz://` deep link resolves when the manifest has no root index document instead of stranding on the not-found page
- Pages that call `preventDefault()` on a context menu no longer also get Freedom's native menu
- Custom RPC endpoints accept `http://` for loopback addresses such as `http://localhost:8545`, and save errors appear at the field (thanks @biafra23!)
- Uploads around 250 MiB no longer stall
- Expired or invalid postage batches fail fast with a clear error instead of stalling uploads
- macOS disk images pass Gatekeeper without an online check
- Internal pages follow the theme picked under Settings > Appearance instead of the operating system's
- Name-resolution warning pages show the typed name in the address bar instead of an on-disk file path, and stay out of history
- A failed page load titles itself instead of leaving the previous page's title on the tab and in history
- A half-typed address survives the page updating around it, and a switch away from the tab and back
- Escape in the address bar goes back to the page's own URL instead of leaving a half-typed fragment
- Arrow keys through the address-bar suggestions stop at the typed text instead of wrapping past it
- Ctrl/Cmd-click and middle-click open a link in a background tab instead of switching to it
- Shift+click opens a link in a new window
- Switching tabs puts the keyboard in the page instead of leaving it on the tab strip
- The tab strip scrolls once the tabs stop fitting instead of clipping the ones past the edge
- Settings opens its existing tab instead of a second copy when reached from the browser menu or the address bar
- The tab context menu closes when the foreground tab changes instead of staying open over another tab
- The Profiles flyout closes when another row of the browser menu is hovered instead of covering it
- Escape closes the browser menu and the Nodes menu, like every other menu in the chrome
- A menu taller than the window scrolls inside itself instead of pushing the toolbar off screen
- A context menu near the window's edge opens back into view instead of covering the pointer
- Bookmarks-bar items open in a background tab on Ctrl/Cmd-click or middle-click, and can be reordered by dragging
- The page context menu closes on navigation instead of acting on the previous page's link
- The Publish and Payments pages and the sidebar's permission screens are readable on the light theme

### Security

- Escape repository-supplied names and identifiers in the Radicle repository viewer's HTML attributes, blocking script execution from a crafted file name
- `window.ethereum` responses reach only the document that made the request, so a reply arriving after a navigation cannot land in the next page
- A remote page that mimics Freedom's error page can no longer choose what the address bar shows when you switch back to its tab
- Updated bundled nodes:
  - [Ant](https://github.com/freedom-hq/ant) 0.5.33 to 0.5.44
- Updated runtime dependencies:
  - Electron 43.0.0 to 44.3.0 (Chromium 150.0.7871.46 to 152.0.7977.78, Node 24.17.0 to 24.20.0)
  - `@corpus-core/colibri-stateless` 1.1.30 to 2.0.6 (thanks @simon-jentzsch!)
  - `@ethersphere/bee-js` 12.2.2 to 13.0.0
  - `better-sqlite3` 12.11.1 to 13.0.3
  - `micro-key-producer` 0.9.0 to 0.10.2
  - `@x402/core` 2.17.0 to 2.25.0
  - `@x402/evm` 2.17.0 to 2.25.0
  - `@scure/bip39` 2.2.0 to 2.4.0

## [0.8.0] - 2026-07-02

### Added

- In-house Rust implementations of the bundled Swarm and IPFS nodes, built for the upcoming mobile apps:
  - Reasoning: mobile needs small binaries and bounded memory; every platform gains speed and room for specialised node features
- [Ant](https://github.com/freedom-hq/ant) 0.5.33, a lean Swarm light node, replaces bundled Bee:
  - Full Bee parity: retrieval, feeds, stamp purchase, publishing, and chequebook payments
  - Instant publishing setup (no more lengthy Gnosis chain-state download)
  - Node data and Swarm identity migrate in place on first launch
- [freedom-ipfs](https://github.com/solardev-xyz/freedom-ipfs) 0.4.3, a retrieval-only IPFS implementation, replaces bundled Kubo:
  - The node runs inside the browser process instead of as a separate daemon
  - No standing peer connections — the node connects instantly when IPFS content loads
  - IPFS load progress in the status bar (Settings > Experimental)
- Support for multiple profiles with separate tabs, history, settings, wallet, identities, and nodes, running side by side in separate windows:
  - Profiles flyout in the browser menu, a native Profiles menu, and a `freedom://profiles` manager page
  - Existing data carries over as the first profile on upgrade
- Prompt to adopt system Swarm or Radicle nodes found on their default ports as external nodes
- `.wei` and `.gwei` name resolution alongside ENS, for navigation and wallet recipients
- `Tabs in title bar` setting on Linux, off by default (thanks @agazso!)

### Changed

- Freedom-managed nodes use dedicated ports (Ant 11633, Radicle 18780), leaving the ecosystem defaults (1633, 8780) to system nodes
- Internal `freedom://` pages (History, Settings, Profiles) open as singleton tabs, focusing the existing tab instead of duplicating it

### Removed

- Local Kubo API and gateway ports (5001, 8080) — the embedded IPFS node exposes no local endpoints

### Fixed

- Opening an `ipfs://` or `ipns://` page with the IPFS node stopped now shows a friendly error page instead of a raw JSON error
- Swarm publishing setup: the Swap xDAI to xBZZ action opens the swap flow again instead of the wallet receive screen
- ENS resolution falls back to the public-RPC quorum during Colibri prover or network outages instead of failing to resolve
- Radicle peer discovery follows the community seeds' move to radicle.network, updating existing configurations
- The Linux taskbar and dock now show the Freedom icon instead of a generic placeholder (also @agazso)

### Security

- Updated runtime dependencies:
  - Electron 41.7.1 to 43.0.0 (Chromium 146.0.7680.216 to 150.0.7871.46, Node 24.15.0 to 24.17.0)
  - `better-sqlite3` 12.10.0 to 12.11.1
  - `ethers` 6.16.0 to 6.17.0
  - `@x402/core` 2.14.0 to 2.17.0
  - `@x402/evm` 2.14.0 to 2.17.0
  - `@ethersphere/bee-js` 12.2.1 to 12.2.2
  - `@ensdomains/content-hash` 3.0.0 to 3.1.1
  - `@corpus-core/colibri-stateless` 1.1.28 to 1.1.30
  - `micro-key-producer` 0.8.6 to 0.9.0
  - `electron-updater` 6.8.3 to 6.8.9
- Override `ws` to ^8.21.0 under `viem` to clear `GHSA-96hv-2xvq-fx4p` (memory-exhaustion DoS); the auto-fix would have downgraded `@x402/evm` across a major
- Updated dev dependencies:
  - `@babel/preset-env` 7.29.7 to 8.0.2 (with `@babel/core` 8)
  - `@playwright/test` 1.60.0 to 1.61.1
  - `electron-builder` 26.8.1 to 26.15.3
  - `eslint` 10.4.1 to 10.6.0
  - `prettier` 3.8.3 to 3.9.4
  - `globals` 17.6.0 to 17.7.0

## [0.7.4] - 2026-06-01

### Added

- Native x402 payment support — pay as you browse, straight from the built-in wallet:
  - Approval card with optional per-origin auto-pay caps
  - Transparent subresource payments, no x402 SDK required
  - Payment history at freedom://payments and in the wallet sidebar
- Swarm publisher identities — pick which identity signs the content you publish:
  - Use a browser EVM wallet as a publisher identity, alongside the existing app and Bee-node identities
  - Manage identities and choose one from a selector when publishing
- `window.swarm` provider gains chunk-level read and write methods for dApps

### Fixed

- Setting up a wallet publisher identity on Windows no longer fails with an EPERM error

### Security

- Updated runtime dependencies:
  - Electron 41.7.0 to 41.7.1 (Chromium 146.0.7680.216, Node 24.15.0 — same as 41.7.0; Electron-side patches only)
  - `@corpus-core/colibri-stateless` 1.1.26 to 1.1.28
- Updated dev dependencies:
  - `eslint` 10.4.0 to 10.4.1

## [0.7.3] - 2026-05-26

### Security

- Updated bundled nodes: Bee 2.7.1 to 2.8.0 (breaking p2p upgrade; older nodes can no longer peer with the network)
- Updated dev dependencies: `@babel/preset-env` 7.29.5 to 7.29.7

## [0.7.2] - 2026-05-24

### Added

- Cryptographic ENS verification via Colibri (`@corpus-core/colibri-stateless`) as the new default resolution path:
  - Forward and reverse lookups verified locally rather than trusted across public RPCs
  - Address-bar shield popover distinguishes Colibri verification from quorum verification
  - Verification mark next to cryptographically verified recipient names on the wallet send review screen
  - Warning when a recipient address claims an ENS name that doesn't forward-verify
  - Reload on an ENS page re-runs verification under the current method (hard reload also bypasses the 15-minute cache)
  - Settings > ENS Resolution: choose between Colibri, the public-RPC quorum, or your own RPC
- Unified network registry as the single source for chains, RPC endpoints, prover endpoints, and keyed RPC providers:
  - Settings > Chains: per-chain endpoint list across three tiers (your RPCs, commercial keyed providers, public RPCs)
  - Add a chain via the chainlist.org catalogue or by hand
  - Settings > RPC Providers: manage Alchemy / Infura / DRPC API keys
- Destination URL preview on link hover, shown in the bottom-left like Chrome and Firefox

### Changed

- Default ENS resolution changed from public-RPC quorum to Colibri (custom-RPC users keep their direct-RPC-first path)
- Wallet, ENS, and the Bee node manager all read chains and RPC endpoints from the unified network registry

### Fixed

- Address-bar copy and paste work as expected on all platforms

### Security

- Swarm dApp provider permission prompts key on the committed page URL, not on the address-bar draft
- Updated runtime dependencies: Electron 41.5.0 to 41.7.0 (Chromium 146.0.7680.216, Node 24.15.0 — same as 41.5.0; Electron-side patches only), `@ethersphere/bee-js` 12.1.0 to 12.2.1, `better-sqlite3` 12.9.0 to 12.10.0, `electron-log` 5.4.3 to 5.4.4
- Updated bundled nodes: Radicle 1.8.0 to 1.9.1
- Updated dev dependencies: `@playwright/test` 1.60.0, `jest` 30.4.2, `babel-jest` 30.4.1, `eslint` 10.4.0, `@babel/preset-env` 7.29.5
- Override `ws` to ^8.21.0 under `ethers` to clear `GHSA-58qx-3vcg-4xpx` (uninitialised memory disclosure); `ethers@6.16.0` pinned `ws@8.17.1`, the auto-fix would have downgraded ethers across a major

## [0.7.1] - 2026-05-07

### Added

- ENS resolution verified across multiple public RPCs:
  - Verification shield in the address bar; clicking it opens a popover with the full resolved URI and per-provider answers
  - Interstitial confirmation page when a resolution can't reach quorum, gated by "Block unverified ENS navigation" (default on)
  - "Cross-RPC verification" section in `freedom://settings` exposing quorum parameters (providers per wave, required matches, per-provider timeout, block anchor, anchor TTL) and toggles
  - Editable list of public Ethereum RPC providers, also in `freedom://settings`

### Changed

- Swarm, IPFS, and IPNS pages load under custom `bzz://`, `ipfs://`, and `ipns://` standard schemes (see README for site-author migration):
  - Origin is the scheme itself: `bzz://<hash>/`, `ipfs://<cid>/`, `ipns://<name>/`
  - Sub-resources proxy via a main-process handler with retries
  - ENS-backed sites use the human-readable name as host (`bzz://swarm.eth/`, `ipfs://vitalik.eth/`), so storage origin stays stable across contenthash updates
- CIDv0 / base58btc inputs canonicalise to CIDv1 base32 / libp2p-key base36:
  - `ipfs://QmXoy.../docs` opens as `ipfs://bafyb.../docs`; `ipns://12D3KooW.../` becomes `ipns://k51.../`
  - Reasoning: Chromium's URL parser lowercases the host, which corrupts mixed-case base58btc encodings; the lowercase-only base32 and base36 forms round-trip cleanly through navigation, the address bar, storage origin, and DevTools
- ENS names display under their resolved transport, with stricter scheme rules:
  - `vitalik.eth` displays as `ipfs://vitalik.eth`, `meinhard.eth` as `bzz://meinhard.eth`
  - Mismatched transport schemes show an error: typing `bzz://name.eth` for an IPFS-hosted name no longer silently switches to IPFS
  - In-page ENS links must carry a scheme (`ens://`, `bzz://`, `ipfs://`, `ipns://`)
- Speculative gateway prefetch during ENS quorum waves (faster first paint on cold-cache lookups)

### Fixed

- Bee's raw 404 JSON suppressed during cold-content Swarm lookups; spinner stays running, and timeouts show the "Content not ready yet" page
- IPFS / IPNS loads on macOS no longer fail with "kubo gateway unreachable"

### Security

- Updated Electron 41.2.1 to 41.5.0, picking up the latest Chromium 146 and Node 24 patches
- Updated bundled nodes: Kubo 0.40.1 to 0.41.0, `@ethersphere/bee-js` 11.1.1 to 12.1.0 (drops local axios override, picks up axios 1.x fixes)
- Updated JS dependencies: ESLint 10.2.1 to 10.3.0, `@scure/bip39` 2.0.1 to 2.2.0, `globals` 17.5.0 to 17.6.0, `micro-key-producer` 0.8.5 to 0.8.6, `@babel/preset-env` 7.29.2 to 7.29.3

## [0.7.0] - 2026-04-19

### Added

- Experimental Identity & Wallet system (Settings > Experimental):
  - Password-protected vault with auto-lock
  - Touch ID quick-unlock on macOS
  - Multiple wallets and accounts, with Ethereum and Gnosis Chain support
  - Publisher Identities screen
  - Configurable ENS RPC
- dApp connections via injected EIP-1193 `window.ethereum` provider, announced via EIP-6963:
  - Per-origin permission grants with a connection banner and management screen
  - Dedicated approval screens for message signing and transactions, with optional auto-approve
- `ethereum:` URI scheme (EIP-681): links like `<a href="ethereum:vitalik.eth@1?value=1e16">` pre-fill the wallet Send screen (native-asset sends only)
- Swarm publishing from a connected Bee node:
  - `freedom://publish` setup page with readiness checklist and funding actions (chequebook deposit, CowSwap swap-to-xBZZ)
  - Stamp manager with batch list, purchase flow, and extension
  - Publish history
  - Experimental `window.swarm` dApp provider with publish and feed journal APIs, gated by per-origin approval
- Wallet Send accepts ENS names (`.eth`, `.box`, subdomains), and shows the recipient's verified primary ENS name on the review screen
- Bee node can now run in light mode (previously ultra-light only)
- Linux AppImage distribution target

### Changed

- ENS resolution uses the Universal Resolver: 3–4× fewer RPC round-trips on cold-cache `.eth` / `.box` navigation; names normalized per ENSIP-15
- Settings moved from a modal to a full `freedom://settings` page
- Toolbar icons, nodes menu, and experimental settings polished for consistency
- Updated bundled nodes: Bee 2.7.0 to 2.7.1, Kubo 0.39.0 to 0.40.1, Radicle 1.6.1 to 1.8.0 (rad-httpd 0.23.0 to 0.24.0)
- Upgraded Electron to 41; all other dependencies refreshed to latest

### Fixed

- IPFS sites using `_redirects` now resolve correctly

## [0.6.2] - 2026-03-01

### Added

- Experimental support for Radicle (decentralized Git hosting) on macOS and Linux:
  - Enable or disable Radicle from Settings > Experimental
  - `rad://` URL handling across navigation and rewriting
  - Bundled Radicle node lifecycle management and packaging support
  - Integrated repo browser page and GitHub-to-Radicle import bridge
  - Automatic seeding of Freedom's canonical Radicle repository when running the bundled node
- Swarm encrypted reference support in navigation and URL rewriting (including 64- and 128-character hex references)

### Fixed

- `Cmd/Ctrl+L` now reliably focuses the address bar even when web content has focus
- Pressing `Cmd/Ctrl+L` and `Escape` now consistently closes open menus and clears stale focus highlights
- Pinned tabs can no longer be closed through keyboard-accelerator close-tab actions

### Security

- Validate protocol-specific identifiers in IPC handlers and URL rewriting to block malformed or malicious input

## [0.6.1] - 2026-02-08

First public open-source release.

### Added

- Keyboard shortcuts: Ctrl+PgUp/PgDn to switch tabs, Ctrl+Shift+PgUp/PgDn to reorder tabs, Ctrl+F4 to close tab, Ctrl+Shift+T to reopen closed tabs, Ctrl+Shift+B to toggle bookmark bar, F11 for fullscreen, F12 for devtools
- Bookmark bar toggle that persists to settings and always shows on new tab page
- About panel with version, copyright, credits, website, and app icon
- DNS-over-HTTPS resolvers (Cloudflare DoH, eth.limo) for reliable dnsaddr and DNSLink resolution
- ESLint, Prettier, and EditorConfig for consistent code formatting

### Changed

- Split reload into soft (Ctrl+R, uses cache) and hard (Ctrl+Shift+R, bypasses cache); toolbar reload button defaults to soft, Shift+click for hard
- Switch IPFS content discovery from DHT to delegated routing via cid.contact

### Fixed

- Address bar staying focused after selecting autocomplete suggestion
- Unreadable pages in dark mode — inject light background/text defaults for external pages that don't support dark mode
- ENS resolution reliability: replace broken RPC providers (llamarpc, ankr, cloudflare-eth replaced with drpc, blastapi, merkle) and fix failed handle cleanup
- View-source address bar and title not updating correctly
- IPFS routing and DNSLink resolution on networks with broken or slow local DNS

### Security

- Add Content Security Policy headers to all internal HTML pages
- Validate IPFS CID format, IPNS names, and block malformed `bzz://` requests
- Harden webview preferences, restrict `freedomAPI` to internal pages only, tighten local API CORS and IPC base URLs, redact logged URLs
- Resolve all npm audit vulnerabilities (11 total: 10 high, 1 moderate)
- Updated dependencies: Electron 39 to 40, electron-builder 26.0 to 26.7, better-sqlite3 12.5 to 12.6, electron-updater 6.6 to 6.7

## [0.6.0] - 2026-01-01

First public preview (binary-only).

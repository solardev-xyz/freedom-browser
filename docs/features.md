# Features

## Decentralized Network Architecture

Freedom runs Swarm, IPFS, and Radicle nodes, an experimental Myotis Ethereum light client, and optional Tor routing, giving you access to decentralized and onion networks from a single interface.

|                          | Swarm                                         | IPFS                                 | Radicle                             |
| ------------------------ | --------------------------------------------- | ------------------------------------ | ----------------------------------- |
| **Protocol**             | `bzz://`                                      | `ipfs://`, `ipns://`                 | `rad://`                            |
| **Node Software**        | Ant (antd, bee-compatible)                    | freedom-ipfsd service process        | freedom-radicled service process    |
| **Hash Format**          | 64 or 128-char hex (encrypted refs supported) | CIDv0 (`Qm...`) or CIDv1 (`bafy...`) | Repository ID (`z...`)              |
| **Managed Gateway Port** | 11633+ (packaged)                             | internal native handler              | internal native handler             |
| **Managed API Port**     | 11633+ (packaged)                             | internal native handler              | internal native handler             |
| **Managed P2P Port**     | 12633+ (packaged)                             | internal native handler              | none (the service's pipes)          |
| **Route Prefix**         | `/bzz/{hash}/`                                | `/ipfs/{cid}/`, `/ipns/{name}/`      | `/api/v1/repos/{rid}/`              |
| **Data Directory**       | `<profile>/ant-data/`                         | `<profile>/ipfs-data/freedom-ipfs/`  | profile-scoped short Radicle home   |
| **Binary Directory**     | `ant-bin/<platform>-<arch>/`                  | `freedom-ipfsd-bin/<os>-<arch>/`     | `freedom-radicled-bin/<os>-<arch>/` |

The binary paths above are the source-build layout that `npm run ant:download`, `npm run ipfsd:download` and `npm run radicled:download` write; packaged builds flatten them to `<resources>/ant-bin/`, `<resources>/freedom-ipfsd/` and `<resources>/freedom-radicled/`.

Source builds (`npm start`) use a different, per-checkout port range; see [Configuration](configuration.md#node-endpoints).

## Smart Node Connection

Freedom manages nodes per browser profile:

1. **Independent Managed Nodes**: By default, each profile has separate Ant, native IPFS, Myotis, Radicle, and Tor data. Ant and Tor use profile-specific non-default ports; IPFS and Radicle run as service processes (freedom-ipfsd, freedom-radicled) and Myotis as an embedded native client, none with loopback API or gateway ports of their own.
2. **Explicit External Nodes**: Profiles can opt into an external Swarm endpoint, an external IPFS gateway, or an external Tor SOCKS5 endpoint under **Settings → Nodes**. External node identity, storage, or circuit state is shared outside that profile. Myotis always uses its embedded native client, and Radicle its freedom-radicled service. An external Swarm node or IPFS gateway has a **Verify content from this node** switch beside its endpoint, on by default: Freedom checks what the node serves against the reference, CID or signed IPNS record it asked for, so the node can't change a page unnoticed. A Swarm node Freedom finds already running and reuses counts as external and has the switch too. Some content can't be checked and loads unverified: an encrypted Swarm reference, a DNSLink name, and an IPNS name whose key type can't be checked. When Freedom connects to an IPFS gateway it asks whether the gateway serves raw blocks; one that doesn't can't be verified, and serves unverified content. With the switch off, the node is trusted for everything it serves. To refuse unverified content instead, turn on **Load only verified content from external nodes** under **Settings → Nodes**, off by default: whatever an external node would serve unverified (from a node whose switch is off or a gateway that can't be verified, a DNSLink name, an IPNS name whose key type can't be checked, an encrypted Swarm reference) doesn't load, and the page says why. Verified content still loads, Freedom's own nodes aren't affected, and the change applies to the pages loaded after it.
3. **Port Conflict Handling**: If a managed Ant or Tor profile port is busy, Freedom picks a free profile port and persists the reassignment.
4. **Visual Feedback**: The Nodes panel and profile settings show whether a node is managed, external/shared, or disabled. When content an external Swarm node or IPFS gateway served fails verification, it doesn't load, and the Nodes panel says "Your external node served content that failed verification" until 10 minutes after the last failure; the node stays in use for everything else.

This means Freedom works seamlessly whether you:

- Run it standalone (bundled Swarm and native IPFS nodes start automatically; Radicle and Myotis startup are opt-in under **Settings → Nodes → Startup**)
- Create multiple independent browser profiles with their own browser data, vault, and managed node state
- Already have a system-wide Swarm daemon running and explicitly configure a profile to use it
- Have port conflicts with other software (Freedom finds and records available profile ports)

Profiles can also be chosen at launch with `--profile <id>`, `FREEDOM_PROFILE` or
`--profile-dir <path>`, and links passed on the command line open as tabs; see
[Command-Line Flags](configuration.md#command-line-flags). On macOS, the packaged app
explicitly allows multiple bundle instances so profile launching can use
`open -n -a Freedom --args --profile=<id>`.

## Profiles and Sidebar

- **Independent Profiles**: Each profile has separate tabs, history, settings, wallets, identities, and managed node data.
- **Side-by-Side Windows**: Open multiple profiles in separate windows; macOS launches distinct application instances when needed.
- **Profile Manager**: Create, rename, open, and remove profiles from `freedom://profiles`.
- **Browser Sidebar**: Switch between wallet, node, and settings panels without leaving the active page.

## Integrated Swarm Node (Ant)

- **Toolbar Toggle**: Click the network icon to access the Nodes panel with independent on/off switches.
- **Live Statistics**: View connected peers, visible network peers, and the Ant node version in real-time.
- **ACT Public Key**: The Nodes menu's Swarm section shows the node's public key (its `/addresses` `publicKey`), shortened, with a copy button that copies the whole key. Give it to someone so they can share access-controlled (ACT) content with your node. It works for the bundled node and an external Bee node alike, and reads **Unknown** with the button off while the node can't be asked. Only the browser chrome reads it; no page can, because a stable node key would identify you across sites.
- **Publishing Setup**: One step from browsing to publishing. Pick a storage plan in the wallet sidebar's **Nodes** tab (or from **Settings → Nodes → Swarm publishing**), approve it in the approvals panel, and send the quoted xDAI to the node, from the Freedom wallet or any wallet by QR code. The node swaps for xBZZ only what its wallet lacks, buys the storage and funds its chequebook deposit, all as part of the purchase you approve. The panel shows what the node's wallet will spend (the storage's price in xBZZ, the deposit, the most xDAI it may swap for xBZZ, and what it sets aside for network fees) and what it buys; the node pays nothing until you approve, a later price above the approved one asks again, and rejecting it, or Cancel in the sidebar, cancels the purchase. Extending or growing a batch and topping up the deposit ask the same way; an extension is only for one of the node's own batches. Freedom also holds the node to what you approved: every transaction it sends goes through Freedom, which lets one out only within the approved amounts, each on its own (the swap, the storage, the deposit, the fees), and refuses anything else that moves value. Freedom buys, extends and tops up only through the Swarm node it runs: an external node you set up yourself, or one already running when Freedom started, sends its transactions past Freedom, so Freedom spends nothing through it and says to buy storage where that node runs. Publishing with the storage such a node already has still works, **View Storage** shows its batches, and its xDAI balance is there to read, not to top up. A purchase waiting for xDAI ends when a node Freedom doesn't run takes over, and waits through a restart of its own. Freedom asks you to pay only your own node wallet, the one your identity's key gives: while the node runs on a temporary identity, before yours is put in, it says it is still setting up this node's wallet. The xDAI sent from the setup is an ordinary wallet payment that History follows; the pay step shows the node wallet's balance and points to History for a payment already sent. A purchase ends in one of three ways, said the same in the sidebar and to the agent: done, on the node's own answer (bought storage says what the node last reported of it, or that Freedom couldn't confirm it is usable, and offers publishing only when it is ready then); failed with nothing sent, which offers **Try Again**; or failed (or cancelled) with "A payment for this purchase may have gone out." Every result lists the top-ups and swaps Freedom recorded for it, each with its hash, the account it was made from and how it ended, whatever account is read later; network fees and storage payments have no record there. A failure like that offers **Check Deposit** and **Start a New Purchase**, a purchase of its own that waits on open payments like any other; a cancellation like that offers **Check Deposit** and **Close**. A failure's reason is only what the node reported, or what Freedom itself did. Check Deposit lists Freedom's own top-ups and swaps of the last day or so, each once, waiting or confirmed, with whether it landed, also before the node has a chequebook, and keeps the ones a recent result points to, marked so, with Dismiss only for the others; batch payments and network fees aren't listed there. Freedom buys storage and tops up the deposit only on Ant v0.5.80 or newer, which holds a write to the price approved. There is no node mode to switch; the storage screen extends or grows a batch the same way. **Custom size and duration** under the plans buys any size from depth 19 (about 112 MB) to depth 28 (about 994 GB) for 1 to 3,650 days, and **Keep Longer** takes any number of days. Sizes everywhere are Swarm's effective volume for unencrypted uploads, what a batch holds with at most a 1-in-1,000 chance of filling early. Storage is bought immutable, so a full batch never overwrites earlier uploads. For about a minute after a purchase Freedom checks the new batch with the node and says what the node last reported of it; a batch the node reports still propagating takes uploads, which finish once it is usable. The storage screen names the site that added a batch through the storage extension, when one is recorded on this device, with a link back to the site and no **Make Bigger**; it never says who paid for a batch. Each batch shows what was stored with it, when the node counts that, and warns a week before it expires and when it is nearly full; a full one reads **Full**, as Freedom publishes nothing more with it, of either kind. A move goes only to a batch that can take new stamps without overwriting any. Uploads move between batches without changing their address: a batch that expires within a week offers **Move Uploads** for uploads it stamped that no longer-lasting batch was seen to cover, and uploads on this device that no batch is seen to pay for in full get their own card with **Move to a Batch**, each row saying which batches stamped it and how much, which delivery Freedom couldn't confirm and what isn't known; it reads **Not paid for** only when every stamp the node records for it is from a batch it lists as expired, and one a live batch stamped in full whose delivery Freedom couldn't confirm is said so there, never as unpaid. The node stamps them with the batch picked and stores them on Swarm again (Ant v0.5.81+). A move that fails part way, times out or is cut off stays on offer until a move to that batch succeeds, since the node counts the chunks it stamped even when some never reached Swarm. An upload with no record of its storage at all (not in the publish history, and stamped by an older node, if at all) shows on that card as **Coverage not known**, since a batch may still pay for it, and so does one whose only record is a move that failed. With no batch to move uploads to, the card says so and what comes next: a batch still on its way, the search for this wallet's storage, or a purchase that may have paid. A batch whose countdown the node can't confirm (Ant's ten-year placeholder, or the -1 it answers after a failed price read) reads **Not known yet**, gets no expiry warning and takes no move. An empty list, or one where no batch has room, is said as what the node lists now: the node looks for storage a site bought for this wallet only after its own search reports done, so the setup shows that first, with the plans behind **See Storage Plans**, Storage offers **Check Again**, a full batch's card says it as a fact, the approval card as what the list showed when it was read, at that time, and plans chosen without room give way once room appears. **Added by** names the site that added a batch, only when one is recorded on this device. An expiring batch's warning says when its coverage ends and that uploads no other storage pays for stop being kept then; keeping it longer is a choice. An extension of a batch your node reports expired is refused, and a price read that fails withdraws the amount to send until a readable one comes. Freedom keeps the warning of a buy that may have paid in its settings: it can't keep one if Freedom stops before that purchase's outcome is recorded, or if the settings file can't be written at all. Check Deposit lists the top-ups and swaps Freedom starts: the node's automatic refills and a purchase's own chequebook deposit aren't among them. A price read on an xBZZ balance the node couldn't read is no price: nothing is asked or shown to pay. Storage, its banners and upload card, the Nodes card and the agent's publication preview state what was observed (a batch's capacity and time, or that they're unknown; what stamped an upload) and never that you need to, or needn't, pay: Buy, Make Bigger, Keep Longer and Move stay as plain actions. Every payment ask (the approval card; the amount to send, rounded up to the cent, with its QR, Send and funding link; the Nodes card's amount; the agent's figure) stands on the balances, the chequebook's shortfall, the storage list and the price it was built from: a newer read that differs withdraws it everywhere, says "The figures changed — review again", and Freedom prices again; a read that fails withdraws the amount to send until a readable one comes, leaving an open approval card open; and approving reads them again before anything is spent, asking again if they differ or can't be read. A batch the node lists as drained is refused for an extension for the rest of the session. A buy that may have paid while Freedom can't confirm a batch keeps its warning, through a restart of Freedom too, until another buy is approved with the warning on its approval card or Storage's **I Checked, Dismiss** is used.
- **Browsing Credit**: The **Nodes** tab shows the node's chequebook as credit that pays peers for faster downloads, which smooth Swarm video needs, and for uploads: what is left to spend, what was spent in the last 24 hours and 7 days (counted from when Freedom first sees each peer, and only while Freedom is running: what a node pays while Freedom is closed is left out), and whether the node is paying peers or on the free tier. [Measured in freedom-hq/ant#126](https://github.com/freedom-hq/ant/pull/126): downloads cost about 0.59 xBZZ per GB when every piece is paid, or roughly 0.16 xBZZ per hour of HD video while the free tier carries most of it (an estimate); uploads cost about 0.22 xBZZ per GB. Spending never goes past what is deposited; when the credit runs out, transfers carry on at the free tier. **Top Up Credit** adds xDAI-paid xBZZ to the deposit through the same approval and pay step as Publishing Setup, without buying storage: you choose the amount (0.05, 0.1 or 0.5 xBZZ, or your own, 0.001 to 10), the node prices that amount, and the approvals panel shows the most xDAI it may swap for it; the screen shows the node wallet's xDAI, which the price the node gives already counts. **Automatic refills** sets how much xBZZ a week the node may move from its wallet into the chequebook on its own when the deposit runs low (Off, 0.001, 0.01 or 0.1 xBZZ). It is off by default: the node then refills nothing by itself; a storage purchase's own deposit is part of what you approve for it, and **Top Up Credit** is the way to add credit. Raising the limit asks in the approvals panel; lowering it or turning it off asks nothing. **Pay peers from the chequebook** is bee's node-wide `swap-enable` switch, for downloads and uploads alike; on an Ant release with #126 it switches the running node at once and is kept for the next start. Turning it off asks nothing; turning it back on asks in the approvals panel. Older releases say "Not supported by this node version", and an ultra-light node, which cannot pay peers, says so too.
- **Automatic Configuration**: First-run setup generates keys and config automatically.
- **Cache**: **Settings → Nodes → Swarm cache size** shows the node's disk cache while that section is open, e.g. `In use: 1.3 GB of 2 GB · 120 MB pinned` (the pinned part only when there is some; pinned and published content doesn't count towards the size). It reads **Counting…** for up to a minute after the node starts while Ant counts an existing cache, and says why when there is no figure: the node isn't running or is still starting, its disk cache couldn't be opened, or it doesn't report one. Figures come from Ant's `GET /v0/cache` in bytes; a node without that route (a reused Bee, an Ant before v0.5.61) is read through `/debugstore`, whose bee-style chunk counts × 4 KB run slightly under the bytes on disk. The same row picks 512 MB, 1 GB, 2 GB (the default), 5 GB, 10 GB or 16 GB; a running node takes the new size at once, without a restart (Ant's `PUT /v0/cache/capacity`), and it is saved for the next start too. A profile whose node already had a cache before this setting existed keeps the 10 GB it was using until a size is picked. On a running node a smaller size removes the oldest cached content straight away. Picked while the node is stopped, the size is only written to its config: Ant doesn't trim the cache when it opens it, only as new content is written, so the space comes back gradually as you browse. A cache made before Ant v0.5.60 may not give the disk space back right away. **Clear cache**, under it, empties the cache after asking ("Swarm pages you've opened will load from the network again. Pinned and published content is kept.") and then says what it freed, e.g. `Freed 1.3 GB.`; it is off, with the reason shown, while the node isn't running or its disk cache is unavailable. Both run through Ant's `/v0/cache` routes ([freedom-hq/ant#149](https://github.com/freedom-hq/ant/issues/149)), called from Freedom's main process only. An external or reused Swarm node keeps its own cache size and cache, managed where it runs.

## Integrated IPFS Native Node

- **Independent Toggle**: Start and stop IPFS separately from Swarm.
- **Saved Pages While Off**: With IPFS switched off, `ipfs://` and `ipns://` pages you've opened before still load from the local store, and the Nodes menu says so. A second copy of the node, a `freedom-ipfsd` process of its own on the same store, serves them in offline routing mode: no routing services, no DHT, no DNS-over-HTTPS. It is started with no network at all (`--network none`): the service opens no connection for it and resolves no name, and on macOS and Linux the operating system denies it the network too. So IPFS itself makes no connection: not to a provider the store still remembers for content it hasn't got, and not to the system's DNS servers. IPNS and DNSLink names resolve only from records saved earlier. An ENS or Tezos name in the address (`ipfs://name.eth`) still resolves through its usual lookup, as it does whenever such a name is opened, so that needs the network. It starts on the first such request, never at launch, and stops when IPFS is switched on. A page that isn't saved shows _Not saved on this device_ instead of a gateway error. A profile with IPFS disabled, or on an external gateway, serves nothing while off, and neither does a private window: its IPFS never reads the profile's store, so it shows the usual page for IPFS being off. A page that wasn't saved loads as soon as IPFS is switched back on: a miss while off leaves nothing behind in the store.
- **Native Transport**: Runs `freedom-ipfs` in `freedom-ipfsd`, a service process Freedom starts and restarts, instead of a loopback Kubo process. It opens no loopback API or gateway port.
- **Content Discovery**: Finds who serves a CID or IPNS name by asking two delegated routing services in parallel, `delegated-ipfs.dev` and `cid.contact`, with the DHT as a fallback. Both services see the CIDs and IPNS names you load; a profile using an external gateway asks neither.
- **Public Addresses Only**: The node connects only to public internet addresses for the peers and providers it finds. An address on your local network or on this computer (`192.168.x.x`, `10.x.x.x`, `localhost` and the like) is refused before any connection is made, whether a provider record, a redirect or a name's DNS answer points at it. So is an IPv6 address that carries such an IPv4 address inside it, under a form or a NAT64 prefix Freedom can identify. An IPFS page therefore can't point the node at an address Freedom identifies as local, and an IPFS provider that serves only on your local network isn't used. The delegated routing services and the DNS-over-HTTPS server Freedom is set up with are exempt.
  - **IPv6-only networks with NAT64**: such a network can translate IPv6 addresses into IPv4 ones under a prefix of its own, which can hide a local IPv4 address inside a public-looking IPv6 one. While the node runs, Freedom asks the DNS servers the operating system lists for the network for those prefixes, and refuses an address under a learned prefix that carries a local IPv4 address. IPv4 connections keep working throughout.
    - **While Freedom is still waiting for answers**, most IPv6 connections wait for them.
    - **If it can't get an answer**, IPv6 addresses outside the forms Freedom recognises without asking are refused. Those forms, the well-known NAT64 prefix (`64:ff9b::/96`) and 6to4 (`2002::/16`), are still checked, and may work. An IPv4-mapped address (`::ffff:` followed by an IPv4 address) is treated as that IPv4 address.
    - **Outside this protection** is translation under a prefix the operating system doesn't expose to Freedom: one announced only in router advertisements (PREF64), or one advertised only by a DNS server hidden behind a manual DNS setting, a VPN or a local resolver. Freedom can't learn such a prefix, so an address under it is treated as the public IPv6 address it looks like, and a local device reached through it isn't refused. The same holds for a new network's prefix, normally for up to about a minute after you switch networks.
- **Route IPFS through Tor (Beta)**: **Settings → Advanced → Route IPFS through Tor**, off by default, sends the built-in IPFS node's traffic through the profile's Tor instead of connecting directly: content discovery, providers, peers and name lookups alike. It costs more than it may seem:
  - **Slower**: every connection goes through a Tor circuit.
  - **Less to find**: the node looks content up only through the delegated routing services, with no DHT, and connects to peers over TCP only, without QUIC. Content that those services don't know about, or that only QUIC peers serve, may not load.
  - **Fails closed**: it needs **Enable Tor (.onion access)**, and it doesn't start Tor. While Tor isn't running, the node doesn't connect at all rather than going direct, and the setting says it is waiting for Tor. Start Tor from the Nodes menu, or with **Start Tor when Freedom opens**.
  - **The built-in node only**: a profile using an external IPFS gateway (**Settings → Nodes**) isn't covered; the setting says so.
  - **Separate circuits**: the profile's node and each private window's use Tor circuits of their own.
  - Switching it on or off applies at once: the node restarts under the new setting, without restarting Freedom.
- **Live Diagnostics**: View native gateway stats and request progress while IPFS/IPNS pages load.
- **External Gateway Mode**: For hosts where the bundled node cannot run, a profile can point IPFS at an external HTTP gateway (e.g. a local Kubo on `:8080`) under **Settings → Nodes**. Verification is on by default in this mode: Freedom checks what the gateway serves against the CID or signed IPNS record it asked for, so the gateway can't change a page unnoticed. Some content stays unverified: everything from a gateway that doesn't serve raw blocks (Freedom asks when it connects), a DNSLink name, and an IPNS name whose key type can't be checked. With **Verify content from this node** off, nothing is checked and the gateway is trusted for every `ipfs://` page it serves. For anything unverified, prefer a gateway you run yourself, or turn on **Load only verified content from external nodes** to refuse it. Address a local Kubo as `http://127.0.0.1:8080`, not `http://localhost:8080`: a default-config Kubo redirects `localhost` requests to its subdomain gateway (`<cid>.ipfs.localhost`), which Freedom deliberately does not follow, so the node reads as unreachable. The gateway's version is detected (and shown in the nodes menu) only for a loopback endpoint, where Kubo's RPC API conventionally sits on `:5001`; a remote gateway is never probed on a port you did not configure.

## Integrated Myotis Light Client (Experimental)

- **Per-profile clients**: Ethereum and Gnosis have independent native runtimes and state for each browser profile.
- **Independent controls**: Each chain has separate startup, runtime, synchronization, peer, and finalized-block controls.
- **Verified chain data**: Wallet and compatible dApp reads can prefer Myotis before falling back through the configured Colibri and RPC methods.
- **No loopback API**: Myotis runs in-process through its native addon and does not expose a managed port.

## Tor `.onion` Access (Experimental)

- **Onion-only routing**: When enabled, Freedom routes only `.onion` hosts through the profile's Arti SOCKS5 proxy; clearnet and decentralized protocols remain direct. The opt-in exceptions are [Route IPFS through Tor](#integrated-ipfs-native-node) and [Route Radicle through Tor](#integrated-radicle-node), which send the built-in IPFS node or the Radicle node through Tor too. A Tor window sends everything its pages load through it (see [Tor Windows](#tor-windows)).
- **Fail-closed behavior**: An `.onion` request goes out only through a running Tor. While Tor is off, starting, stopped or crashed, normal and private windows hold `.onion` requests back instead of handing the name to the system resolver.
- **Starts when needed**: An `.onion` address opened in a normal or private window while Tor isn't running shows a "Waiting for Tor" notice, keeping the address in the address bar, and opens once Tor is connected. If Settings > Advanced > Enable Tor is on, Tor starts by itself. If it's off, an address you typed or opened from a bookmark turns it on and starts it; a page that links or redirects to an `.onion` address shows a notice with a Start Tor button instead, since starting Tor shows on your network. A form isn't sent again by itself. Where Tor can't run (its mode is Disabled for this profile, or the build bundles no Tor), nothing is started or turned on and the notice says why; a start that fails says so, with Start Tor to try again.
- **Profile isolation**: Managed Tor state, cache, endpoint, and private-window routing are profile-scoped.
- **Optional binary**: Source builds require `npm run tor:download`; the release workflow bundles Tor for macOS arm64, Linux x64/arm64 and Windows x64. Windows x64 bundling landed in September 2026, so only releases cut after that carry Arti on Windows — an earlier Windows install has none.
- **Bundled or nothing**: Arti is compiled host-only from crates.io, so each release runner builds its own platform's binary. The Tor rows are hidden from Settings (Advanced, and Tor's startup row under Nodes) on any build that carries no Arti binary (a source build that skipped `npm run tor:download`, or a Windows release cut before Windows bundling landed), unless the integration is already enabled — an external Tor SOCKS proxy needs no bundled binary. No Windows ARM64 build is published; it would need the same build step on an ARM64 Windows runner.

## Integrated Radicle Node

- **Service Process**: Runs Radicle in `freedom-radicled`, a process of its own that Freedom starts, restarts and talks to over its pipes (freedom-core design 0008) — no `radicle-node`/`radicle-httpd` daemons, no loopback HTTP API, and no control socket, so the `rad` CLI can't attach to it.
- **Provider Actions**: `window.radicle` seeding, identity, repository listing, COB writes, and GitHub imports all go to that node.
- **Identity from the Vault**: On a profile with a vault, the node's identity is derived from it, and its key reaches the node sealed at each start, never stored in a file; the node starts once the vault is unlocked. A profile without a vault gets a throwaway identity at each start, for reading, browsing and seeding.
- **Profile Control**: Enable or disable Radicle per profile under **Settings → Nodes**.
- **Node Toggle**: Start and stop Radicle from the Nodes panel; automatic startup is opt-in under **Settings → Nodes → Startup → Start Radicle node**.
- **Route through Tor** (Beta): **Settings → Advanced → Route Radicle through Tor**, off by default and available while Enable Tor is on, sends the Radicle node's connections through the profile's Tor SOCKS endpoint, so cloning and syncing are slower. If Tor isn't running when the node starts or restarts, no Radicle node runs (Waiting for Tor) rather than one connecting directly, so `rad:` pages don't load, local repositories included. If Tor stops after the node has started, the node keeps running and its connections fail rather than going direct. Switching the setting restarts the node; on a profile whose vault is locked, the new node waits for the next unlock.
- **Don't announce what I seed** (Beta): **Settings → Advanced → Don't announce what I seed**, off by default, so the node announces what it seeds, as Radicle does: each peer it connects to gets its signed list of the repositories it seeds, and after each fetch it announces the repository's new state. On, other nodes aren't told which repositories it seeds: the list it sends is empty (so peers also drop what an earlier list told them), it subscribes to every repository rather than to the ones it seeds, it announces nothing after a fetch, and it passes on no other node's announcements. It still shares a repository with a node that asks for it, and the issues and comments you write are still announced, or they'd reach no one, so other nodes learn of those, and of their repository. Either way, the nodes it fetches a repository from see that it asked. Switching the setting restarts the node; on a profile whose vault is locked, the new node waits for the next unlock.
- **Live Statistics**: View connected peers, seeded repos, the node's version, and Node ID.
- **Repository Seeding**: Seed Radicle repositories directly from the browser to help replicate them across the network.
- **Seeding from private windows** (Beta): **Settings → Advanced → Allow seeding from private windows**, off by default. Off, a private window only reads repositories, and a repository page there shows where to turn this on instead of the Seed button. On, the Seed button works in a private window too, once you confirm the prompt Freedom shows: the repository then stays in the profile after the window closes. What the prompt says next follows **Don't announce what I seed**: off, that the node announces the repository to its peers, as a normal window's seed does; on, that it doesn't, though the peers it fetches the repository from see the request. If that setting changes while the prompt is open, Freedom asks again with the new wording. Syncing, imports, issue and comment writes, and unseeding stay unavailable in private windows either way.
- **Windows**: The node ships in the Windows x64 and ARM64 builds (the x64 binary, emulated on ARM64).
- **No confidentiality between nodes yet**: Radicle 1.x sends node-to-node traffic unencrypted, and its handshake lets a node pass itself off as another Node ID, so anyone on the path can read a repository's traffic and fetch a private repository. Signed refs still stop anyone forging its contents. Tor or a VPN doesn't prevent this. The fix is Radicle 2.0's new transport, which isn't compatible with 1.x ([#694](https://github.com/solardev-xyz/freedom-browser/issues/694)).

## Universal Address Bar

Enter any of the following in the address bar:

| Input Type    | Example                                                                     |
| ------------- | --------------------------------------------------------------------------- |
| Swarm Hash    | `a1b2c3...` (64 or 128 hex characters)                                      |
| Swarm URL     | `bzz://a1b2c3.../path/to/file.html`                                         |
| IPFS CID      | `QmHash...` or `bafybeic...`                                                |
| IPFS URL      | `ipfs://QmHash.../path`                                                     |
| IPNS URL      | `ipns://k51...` or `ipns://domain.eth`                                      |
| Onchain App   | `web3://0x0000...56c6` or `web3://0x0000...56c6:100/` (chain ID optional)   |
| Radicle ID    | `rad://z3gqc...`                                                            |
| Onion URL     | `http://example.onion`                                                      |
| Ethereum Name | `vitalik.eth`, `mysite.box`, `alice.wei`, `apoorv.gwei`, `mysite.eth/about` |
| Tezos Domain  | `mysite.tez`, `ipfs://mysite.tez/docs`                                      |
| HTTP(S) URL   | `https://example.com`                                                       |
| Domain        | `example.com` (auto-prefixes `https://`)                                    |
| Search Query  | `how to publish to swarm` (anything that is not a URL, hash, or name)       |

The address bar also provides **autocomplete suggestions** from browsing history as you type.

Input that is not a URL, hash, or name is sent to your search engine — DuckDuckGo by default. Pick another under **Settings → Search** (Google, DuckDuckGo, Bing, Brave Search, Ecosia, Startpage), or add your own with an HTTPS URL template containing `{searchTerms}`.

## Ethereum Name Resolution

- **Automatic Resolution**: `.eth`, `.box`, `.wei`, and `.gwei` domains resolve to their Swarm, IPFS, or IPNS content. `.eth` and `.box` use ENS; `.wei` uses Wei Name Service (WNS); `.gwei` uses Gwei Name Service (GNS).
- **CCIP-Read Support**: `.box` domains resolve via offchain CCIP-Read (EIP-3668). Freedom pins no gateway host of its own: the gateway URLs come from the resolver's on-chain `OffchainLookup` revert (currently operated by 3DNS).
- **Protocol Detection**: Automatically detects and routes to Swarm (`bzz://`), IPFS (`ipfs://`), or IPNS (`ipns://`) content.
- **Transport-Aware Address Bar**: After resolution, the address bar shows the resolved transport with the name as the host — e.g. `vitalik.eth` resolves and displays as `ipfs://vitalik.eth`, a Swarm-backed `mysite.eth` displays as `bzz://mysite.eth`, a WNS-backed `alice.wei` displays as `ipfs://alice.wei`, and a GNS-backed `apoorv.gwei` displays as `ipfs://apoorv.gwei`. The legacy `ens://` form is still accepted as input (and stored bookmarks keep working) but is no longer the canonical display.
- **Typed Scheme Is an Assertion**: Typing `bzz://name.eth`, `ipfs://name.eth`, `ipns://name.eth`, or the equivalent `.wei`/`.gwei` forms only resolves if the contenthash matches the typed transport. Mismatches surface as a "resolves to X, not Y" message rather than silently switching transports — same rule the `bzz://` protocol handler enforces for subresource fetches. Bare names and the legacy `ens://` form make no assertion and accept any supported transport.
- **Path Forwarding**: Paths appended to names (e.g., `mysite.eth/docs`, `alice.wei/docs`, `apoorv.gwei/docs`) are preserved after resolution.
- **Gateway Links, Offered Natively**: A page on an ENS or Swarm gateway (`vitalik.eth.limo`, `vitalik.eth.link`, `vitalik.bzz.link`, or `<swarm-cid>.bzz.link`) stays the https page it is — Freedom never rewrites the URL. When the name has IPFS, IPNS or Swarm content (or the host is a valid Swarm CID), an **Open without gateway** pill appears at the right end of the address bar, its icon the target protocol and its tooltip the destination; its popover shows the native address (e.g. `ipfs://vitalik.eth/…`, path, query and fragment kept) and opens it. `<name>.bzz.link` stands for `<name>.eth` (the gateway appends `.eth`) and is offered as `bzz://<name>.eth` only when that name's content is on Swarm. No content, a failed lookup or an invalid CID shows no pill. Links clicked inside a page get the same offer once they arrive. **Always open without gateway** (off by default) sends such pages to the native address by itself; it is a checkbox in that popover and at the foot of the trust popover, and a row under **Settings → Networks → Name Resolution**. A gateway page reached with Back is left where it is.
- **In-HTML Links**: Ethereum name links inside web pages must carry a scheme — `ens://name.eth`, `bzz://name.eth`, `ipfs://name.eth`, `ipns://name.eth`, `bzz://name.wei`, `ipfs://name.wei`, `ipns://name.wei`, `bzz://name.gwei`, `ipfs://name.gwei`, or `ipns://name.gwei`. Bare hrefs like `<a href="vitalik.eth">` are relative URLs by HTML/URL-spec rules and resolve against the page's base before any of our handlers see them; bare names are only resolved in the address bar, where input is always absolute.

## Tezos Domains Website Resolution

- **Native on-chain resolution**: Bare `.tez` names are resolved directly from the Tezos Domains mainnet registry through three public Tezos RPC endpoints. Freedom follows the upgradeable proxy, discovers the annotated records and expiry big maps, pins all providers to one block, and requires a 2-of-3 matching result before marking it verified. Set `TEZOS_RPC` to prepend an endpoint; the quorum still reads only the first three of the list, so a prepended endpoint displaces the last default rather than adding a fourth. It must serve Tezos **mainnet**, since the chain ID is verified on every lookup.
- **Published website records**: `web:redirect_url` takes precedence over `web:content_url`, matching Tezos Domains publishing semantics. HTTP(S) records navigate directly; IPFS and IPNS records stay on Freedom's native transports and keep the `.tez` name as the page origin.
- **Paths and assertions**: A base path embedded in the published URI is preserved when an address-bar path is appended. Typed `ipfs://name.tez` and `ipns://name.tez` forms assert that transport; `ens://name.tez` is intentionally rejected because `.tez` is not ENS.
- **Expiry and caching**: Expired domains do not resolve. Positive cache entries honor `td:ttl` within a bounded lifetime and never outlive the on-chain expiry; negative results use a short cache.

## Contract-hosted Applications (`web3://`)

- **Draft ERC-8244 support**: `web3://<contract>:<chainId>/` loads an application whose HTML lives in contract storage. The chain ID is optional and defaults to Ethereum mainnet.
- **No gateway**: The document is read through the same chain data the wallet uses, not an HTTP gateway or a page-selected RPC endpoint.
- **Chain-scoped origin**: Each contract-and-chain pair gets its own web-storage origin and wallet permission key; the wallet provider is pinned to the app's chain and `wallet_switchEthereumChain` cannot move it.

See [contract-hosted applications](protocols/onchain-apps.md) for the origin model, sandbox, and limits.

## Tabbed Browsing

- **Multiple Tabs**: Open multiple pages simultaneously with `Cmd+T`.
- **Tab Management**: Close tabs with `Cmd+W` or middle-click.
- **Audio Indicators & Mute**: Tabs playing sound show a speaker icon; click it (or use "Mute Tab" in the tab context menu) to mute or unmute the tab. Mute survives navigation within the tab.
- **Drag & Drop Reordering**: Rearrange tabs by dragging.
- **Per-Tab State**: Each tab maintains its own navigation history, address bar state, and bzz/ipfs base.
- **Link Handling**: Links that open new windows are captured and opened in new tabs instead.

## Navigation Controls

- **Back/Forward**: Standard browser history navigation per tab.
- **Swipe between pages (macOS)**: A two-finger sideways swipe on the trackpad that scrolls past the page's left edge goes back, and one past its right edge goes forward (with natural scrolling on, swipe right to go back). An arrow slides in from the page's edge, and the page changes as soon as it fills in, without waiting for the scroll's momentum to end; the rest of that scroll then never goes back a second time. Follows System Settings → Trackpad → More Gestures → **Swipe between pages**, including its three-finger form. A page that scrolls sideways, cancels the scroll or sets `overscroll-behavior-x` keeps the gesture, and a swipe that starts over an embedded frame (an `<iframe>`, from any site, the page's own included) does not navigate. A tab never takes the Agent's own scroll for a swipe: while Agent automation scrolls a tab, that tab takes no swipe.
- **Reload**: Refresh the current page (uses cache; hard reload bypasses it). On error pages, retries the original URL.
- **Stop**: Cancel page loading mid-request.
- **Home**: Return to the welcome page.
- **Keyboard Shortcuts** (the complete set of remappable defaults, mirroring `src/shared/shortcuts.js` — remap them under Settings > Shortcuts by clicking a binding and pressing the new combination; changes apply immediately. `Cmd+Q` and the standard Cut/Copy/Paste/Select-All/Undo set stay reserved, and the Developer Tools bindings are shown but locked):
  - `Cmd+N` / `Ctrl+N`: New window
  - `Cmd+Shift+N` / `Ctrl+Shift+N`: New private window
  - `Cmd+Option+N` / `Alt+Shift+N`: New Tor window
  - `Cmd+T` / `Ctrl+T`: New tab
  - `Cmd+W` / `Ctrl+W` / `Ctrl+F4`: Close tab
  - `Cmd+Shift+T` / `Ctrl+Shift+T`: Reopen last closed tab
  - `Ctrl+PageDown` / `Ctrl+Tab` / `Cmd+Shift+]`: Next tab
  - `Ctrl+PageUp` / `Ctrl+Shift+Tab` / `Cmd+Shift+[`: Previous tab
  - `Ctrl+Shift+PageDown`: Move tab right
  - `Ctrl+Shift+PageUp`: Move tab left
  - `Cmd+1` / `Cmd+2` / `Cmd+3` / `Cmd+4` / `Cmd+5` / `Cmd+6` / `Cmd+7` / `Cmd+8` (`Ctrl+1` / `Ctrl+2` / `Ctrl+3` / `Ctrl+4` / `Ctrl+5` / `Ctrl+6` / `Ctrl+7` / `Ctrl+8` on Windows and Linux): Select tab 1–8 of the window (nothing happens if there are fewer tabs; Linux also accepts `Alt+1` to `Alt+8`, as Chrome does). Bound to the digit keys themselves, so on AZERTY and other layouts where the digits need Shift, the unshifted key in that position works. One exception on French AZERTY: there the `6` key types `-` unshifted, so that press zooms out instead, whether the page or the toolbar has focus (and still does if Select tab 6 is remapped to another chord). As with `Ctrl+-` on a US layout, a page that handles that key itself can keep it. On Czech the `1` key types `+`, and that press still selects tab 1 (Zoom in keeps its own `=` key there)
  - `Cmd+9` / `Ctrl+9`: Select the last tab, however many there are (Linux also accepts `Alt+9`)
  - `Cmd+R` / `Ctrl+R`: Reload (from cache)
  - `Cmd+Shift+R` / `Ctrl+Shift+R`: Hard reload (bypass cache)
  - `Cmd+F` / `Ctrl+F`: Find in page
  - `Cmd+=` / `Ctrl+=` / `Cmd+Shift+=` / `Ctrl+Shift+=` / `Cmd+Plus` / `Ctrl+Plus`: Zoom in (steps the active page 10% up to 500%)
  - `Cmd+-` / `Ctrl+-`: Zoom out (steps the active page 10% down to 25%)
  - `Cmd+0` / `Ctrl+0`: Actual size (resets the active page to 100%)
  - `Cmd+L` / `Ctrl+L`: Focus address bar
  - `Cmd+[` / `Alt+Left`: Back
  - `Cmd+]` / `Alt+Right`: Forward
  - `Cmd+Y` / `Ctrl+H`: Show all history
  - `Cmd+Shift+J` / `Ctrl+Shift+J`: Downloads
  - `Cmd+Shift+B` / `Ctrl+Shift+B`: Toggle bookmark bar
  - `Cmd+Shift+W` / `Ctrl+Shift+W`: Toggle wallet sidebar
  - `Cmd+K` / `Ctrl+K`: Show Agent (opens the floating Agent composer, returns the keyboard to it from the page, or closes it when it already has focus)
  - `Cmd+Enter` / `Ctrl+Enter`: Start dictation (only with the Agent composer focused; does not send the prompt). This and Show Agent exist only while AI is on (Settings → AI): with AI off they are not listed in Settings > Shortcuts, do nothing, and leave their keys free for other shortcuts; a remap of either is kept for when AI is turned back on
  - `F11`: Toggle full screen (hides the tab strip, toolbar, bookmarks bar and sidebar so the page fills the screen; leaving restores them as they were; as in Chrome's and Firefox's F11 mode, `Escape` stays the page's and does not leave, and a site's permission prompt brings the toolbar back while it is open)
  - `Cmd+Shift+D` / `Ctrl+Shift+D`: Hide toolbars, also View → Hide Toolbars and Hide Toolbars in the hamburger menu (hides the tab strip, toolbar, bookmarks bar and sidebars as full screen does, and on macOS the traffic lights, while the page stays in a normal window, for screen recordings and live streams; pointing at the very top edge reveals a thin bar to move the window by, with the page's title, the traffic lights and a button to show the toolbars again, which folds the moment the pointer leaves)
  - `Cmd+Alt+I` / `Ctrl+Shift+I` / `F12`: Developer Tools (listed for reference; all three are locked, not remappable)
- **Fixed Keys**: Not part of the registry above and not remappable — `Escape` stops loading or restores the address bar, closes any open menu or popover (the hamburger and Nodes menus included; an open Profiles flyout closes first, the hamburger on a second press) and returns focus to the control that opened it, and in the find bar `Enter` jumps to the next match, `Shift+Enter` to the previous, and `Esc` closes it.
- **Zoom**: The zoom bindings above act on the active page (the same target and 10% step as the hamburger menu's − / + controls, which stay in sync with them), not on the browser chrome. Only the first binding on each row is remappable; the rest are fixed aliases that always stay active, listed as "Also …" in Settings > Shortcuts. Zoom In carries them because `=` sits behind Shift on many layouts (German, Spanish, Italian, Swiss and the Nordic ones all put it on `Shift+0`), where `Cmd`/`Ctrl` + `=` alone can never fire. All three actions additionally answer to the numeric keypad — `Num +`, `Num -` and `Num 0` — which the accelerator parser treats as keys distinct from the main row. Each action appears once under View > Zoom In / Zoom Out / Actual Size; the alias rows are hidden.
- **No Keyboard Binding**: Print has no shortcut; use the hamburger menu's Print entry.

## Freedom Agent

AI is off by default for each profile. Enable it in **Settings → AI**
(`freedom://settings/ai`), then connect your own model provider or a local Ollama
model there. The start page offers a dismissible invitation to try it. Once
enabled, open Agent from the toolbar or with `Cmd+K` / `Ctrl+K`, then ask it to research pages, compare sources,
or work on a project. Conversations appear over the page; Agent-first mode gives
the conversation the full window.

The [Agent privacy guide](user/ai-what-it-sees.md), linked beside
**Settings → AI → Enable AI features** and from every start-page setup step,
explains shared pages, signed-in websites, files, providers and dictation.

A new chat offers starting prompts below the composer for a game, personal
website, source comparison or project review. Choosing one starts that task
immediately with any attached files. You can also write your own prompt. Publishing
and purchases keep their normal approval steps.

- **Browser work:** Agent uses conversation-owned tabs and can delegate independent
  work to helpers. Helper cards show progress, reports, and individual Stop controls.
- **Start-page banner:** Until Agent is set up, the built-in start page shows one card
  for the next step: **Set up** while AI is off, **Connect a model** once it is on, and
  **Turn on** when a model is connected but AI is off again. Its × hides that step
  only; reaching another step shows the card again. Following it does not enable AI or
  start a task.
- **Project work:** Create a managed workspace or attach an existing folder read-only.
  Grant editing separately. Drag files into the composer to attach them to a prompt.
  File, diff, and history viewers open in browser tabs; managed workspaces retain Git history.
- **AI settings:** Provider connections, model discovery, favourites and the default
  model for new chats live in Settings → AI. An existing conversation keeps its
  model. Turning AI off stops Agent work and pending approvals, hides Agent entry
  points and prevents model requests; it keeps chats, connections, attachments and
  projects. Already-running preview servers keep running. Dispatched external
  effects are not undone. Turning it back on restores access.
- **Connections and permissions:** Manage MCP services from the composer's `+` menu.
  Permission controls govern consequential actions and command access. The conversation
  privacy panel reports provider settings and the evidence available for that conversation.
- **Voice dictation:** The composer microphone shows words or phrases while you
  speak, with a microphone-driven spectrum. Escape finishes and keeps the text; Return
  finishes transcription and sends the complete prompt. It starts immediately with a supported connected API
  service; setup also offers an optional local Whisper download. Change the service and language in Settings → AI
  or the microphone's options. Audio privacy is separate from chat-model privacy.
  See [dictation setup and draft limitations](agent-dictation.md).
- **Domain skills (experimental):** Inspect and quote .eth/.wei/.gwei names, register
  or renew through wallet approvals, and manage website/address/text records.
  [Scope, supported contracts and qualification](domain-management.md).
- **Windows projects:** First use requires administrator setup of restricted execution
  accounts and network rules. Subsequent commands run without administrator rights.
  Windows confines writes but allows broader file reads than the macOS and Linux
  backends. Strictly offline shell commands are unavailable: commands require the
  existing direct-network approval, once for the exact command and directory or
  for the conversation if that scope is chosen. Built-in read, write, search and
  history tools remain available. Commands use PowerShell, including `npm.cmd`
  and `npx.cmd`. Browser networking is independent of command permissions.

## Bookmarks

- **Address Bar Star**: Click the star icon to bookmark or unbookmark the current page.
- **Supported Protocols**: Bookmark any `bzz://`, `ipfs://`, `ipns://`, `web3://`, `rad://`, `freedom://`, `http://`, or `https://` URL. The legacy `ens://` form is bookmarkable too, so older bookmarks and the seeded `ens://` defaults keep working.
- **Named Bookmarks**: Name and edit bookmarks via modal or right-click.
- **Open Where You Want**: A plain click opens the bookmark in the current tab; `Cmd`/`Ctrl`+click or middle-click opens it in a background tab and leaves the page you are on alone (add `Shift` to switch to the new tab); `Shift`+click opens it in a new window.
- **Reorder by Drag**: Drag an entry along the bookmarks bar to move it; the new order is saved and is the order the bar shows on the next launch.
- **Bookmarks Bar**: Quick access below the toolbar, with an overflow menu when bookmarks don't fit. Always visible on the new tab page; toggle visibility on other pages with `Cmd+Shift+B` / `Ctrl+Shift+B` (persisted across sessions).

## Browsing History

- **Automatic Recording**: Pages are recorded as you browse.
- **History Page**: View and search your browsing history at `freedom://history`.
- **History Menu**: The application menu's History menu (the macOS menu bar, the window menu bar on Linux and Windows) offers Back and Forward for the active tab, a **Recently Closed** list (the tabs Reopen Closed Tab would bring back, across your open windows, newest first; clicking one reopens it in the window it was closed in), a **Recently Visited** list of your 15 latest history entries (title, or the address when a page has none, with its cached favicon; clicking one loads it in the active tab exactly as if typed into the address bar), and Show All History at the bottom. The lists follow history as it changes: removing entries or clearing history takes them out of the menu at once. Private windows never contribute to either list, internal `freedom://` pages are left out, and each profile lists only its own history.

## Private Windows

- **Open**: `Cmd+Shift+N` / `Ctrl+Shift+N` (the default — remappable under Settings > Shortcuts, applies immediately) or File > New Private Window. Private windows have a dark, badged chrome so they're recognisable at a glance.
- **Ephemeral by construction**: Every private window runs its webviews on a unique in-memory session (`private-<uuid>` partition, never written to disk). Cookies, logins, caches, and site data evaporate when the window closes.
- **No local traces**: Nothing browsed in a private window is written to history, the favicon cache, or address-bar autocomplete. Downloads still work, but their entries are kept in memory only — never written to the profile's download database, visible only inside the private window, and gone when it closes (saved files stay on disk). Site-permission decisions made in a private window last only as long as the window — never remembered, even if you tick "remember" — and belong to that window alone: removing one from the address-bar indicator there does not touch the decisions your normal windows are running on.
- **Wallet disabled**: Your identity and wallet are persistent by design, so they are unavailable in private windows — pages see no `window.ethereum` / `window.swarm` / `window.radicle` (nothing announces via EIP-6963), and x402 pay-per-request interception is off. The wallet toggle still opens the sidebar, but it reads "Wallet is unavailable in private windows" instead of offering identity setup. Use a normal window for anything wallet-related.
- **Radicle is read-only**: `rad:` repositories open from the profile's node, but a private window can't seed, sync or write to them, unless **Settings → Advanced → Allow seeding from private windows** is on: then it can seed, after a prompt, and the repository stays in the profile, announced to the node's peers unless **Don't announce what I seed** is on (see [Integrated Radicle Node](#integrated-radicle-node)).
- **Decentralized protocols still work**: `bzz://`, `ipfs://`, `ipns://`, and ENS names resolve and load through the shared local nodes, `web3://` onchain apps render through the wallet's chain data (without a wallet provider — see above), and `.onion` sites route through Tor in private windows too when Tor is enabled. Publishing (which records publish history) is unavailable from private windows.
- **What private windows do NOT protect**: This is local privacy, not anonymity. Websites you sign in to still know it's you; your network operator can still see your traffic; Swarm/IPFS/Radicle peers still see your nodes' requests; and your IP address remains visible to every site and peer. The private new-tab page spells this out.

## Tor Windows

- **Open**: `Cmd+Option+N` / `Alt+Shift+N` (remappable under Settings > Shortcuts), File > New Tor Window, or New Tor Window in the ☰ menu. A Tor window is a private window (everything above applies) whose pages all go through the bundled Tor client (Arti): sites see a Tor address instead of yours, and your network sees that you use Tor but not which sites you visit. Its chrome is dark teal-green with a **Tor** badge showing Tor's state: connecting, connected, not connected or not running.
- **Starts Tor**: Opening a Tor window starts Tor if it isn't running, and turns on Settings > Advanced > Enable Tor if it's off. If Tor stops while the window is open, the next page loaded in it starts Tor again. A page asked for while Tor connects shows a "Waiting for Tor" notice, keeping the address in the address bar, and opens once Tor is connected; Reload asks for it again.
- **Everything through Tor, or nothing**: The window's session sends every request to Arti's SOCKS5 port, loopback addresses included, and Tor resolves the names, so they don't reach your DNS. While Tor isn't connected, pages fail to load rather than going direct; the window stays pointed at Tor when Tor stops. WebRTC can't send UDP outside the proxy, so it can't reveal your IP address. One gap is left ([#1247](https://github.com/solardev-xyz/freedom-browser/issues/1247)): through WebRTC in a blank frame, a page can still have a name of its choosing looked up outside Tor, as an mDNS query on your local network for a `.local` name and, with DNS over HTTPS on ([#472](https://github.com/solardev-xyz/freedom-browser/issues/472)), at the DNS provider for any name. That never gives the site your IP address, but a site working with someone on your network, or with the DNS provider, could tie the visit to you. Sites can't ask for your location: the OS knows where you are, Tor or not. Site permissions you saved in normal windows don't apply in a Tor window (an app allowed to open `magnet:` links would connect outside Tor): sites ask again, and the answers last as long as the window. Links opened in a new window from a Tor window open in another Tor window.
- **No Swarm, IPFS, Radicle or ENS names**: These load through your own nodes and blockchain RPC providers, which don't go through Tor, so a Tor window doesn't open them: a typed name or `bzz://`, `ipfs://`, `ipns://`, `rad://` or `web3://` address shows the Tor page's notice, and the window refuses the name lookups.
- **What it doesn't do**: It isn't Tor Browser. Sites can still recognise Freedom's fingerprint across visits, sites you sign in to still know it's you, and Freedom's own requests (updates, the wallet, RPC providers) don't go through Tor. Sites aren't kept apart either: every Tor window and tab, and `.onion` sites in normal and private windows, use the same Tor client on one SOCKS port with no per-site isolation, so they share Tor's circuits. Sites open at the same time, even in different Tor windows, can see the same Tor exit address and tie the visits together, where Tor Browser gives each site its own circuit. The Tor window's start page says so.
- **When Tor can't run**: With the profile's Tor set to Disabled (Settings > Nodes), or on a source build with no Arti bundled (`npm run tor:download` fetches it) and no external Tor configured, opening a Tor window doesn't turn on Settings > Advanced > Enable Tor or try to start Tor. The Tor badge reads "off for this profile" or "not installed", and a page asked for in the window shows a notice saying which, instead of "Waiting for Tor", with its address kept in the address bar.

## Downloads

- **Download Manager**: Every download — http(s), `bzz://`, `ipfs://`/`ipns://`, and data URIs — is tracked with progress, pause/resume, and cancel.
- **Shelf**: A compact card in the bottom corner shows progress and offers Cancel; on completion it offers Open and Show in Folder, then dismisses itself. Files are never opened automatically. While any card is up, a "Full Download History" action under them opens the downloads page.
- **Downloads Page**: View and search download history at `freedom://downloads` (`Cmd+Shift+J` / `Ctrl+Shift+J`), with per-item open / show-in-folder / remove and Clear All. Reachable from the hamburger menu's Downloads entry (directly after History) and from the application menu — Window > Downloads on macOS, History > Downloads on Linux and Windows. Every entry point focuses the existing downloads tab instead of opening a second one.
- **Save Location**: Files land in the OS Downloads folder by default; enable "Ask where to save each file" under Settings > Downloads for a save dialog per download.

## Ad Blocking

- **Request Blocking**: Blocks ads and trackers with Ghostery's blocking engine.
- **List Categories**: Configure EasyList, EasyPrivacy, cookie-notice, and annoyance lists independently. "Block ads" also covers uBlock Origin's own filters, which are bundled with each release and not yet part of the Swarm updates.
- **Scriptlets**: List rules that have to patch a page's scripts — for example removing YouTube's video-ad entries from the player's data — run before the page's own code, in the page and in its frames.
- **Authenticated Updates**: Optional Swarm-delivered updates require a pinned signer, valid manifest shape, increasing version, and matching content hashes before activation.
- **Per-Site Allowlist**: Exempt individual hosts from filtering in Settings.

## Wallet and dApp Integration

- **Multiple Accounts**: Create and manage software wallets per profile.
- **Derivation Paths**: Add an account at a Ledger Live, MetaMask or Legacy (MEW / MyCrypto) path, or a custom one, to reach addresses from a seed used in another wallet. You can also pick a path when importing a recovery phrase, and the account is added next to the main wallet. Paths holding Freedom's own node, publishing and site encryption keys can't be added, which includes MetaMask's second account (`m/44'/60'/0'/0/1`), the Swarm node wallet.
- **BIP-39 Passphrase**: Add a passphrase (the "25th word") when creating a wallet or importing a recovery phrase, under Advanced. It changes every key the seed gives, node, publishing and site encryption keys included. It's stored in the encrypted vault, so unlocking and Touch ID work as usual, and the recovery phrase screen shows it with the words. Restoring needs both, and a wrong passphrase gives a different, empty wallet with no error, so importing shows the address first. An existing vault can't gain one, because every key would change; use a second profile to hold that wallet.
- **Account List Export and Import**: Save every account's name and address to a file, under Accounts in the wallet sidebar's Settings tab, and import it on another computer or after a reinstall. The file holds no keys, recovery phrase or passphrase. Importing renames accounts already in the list and never deletes any. It adds a recovery-phrase account only when the unlocked vault derives that address, and a Safe only when its owners are there and its address follows from them. Ledger and phone accounts are added from the device as usual; importing the same file again then restores their names.
- **Ledger Support**: Connect Ledger Ethereum accounts over USB and confirm signatures and transactions on the device.
- **Phone Signing**: Pair your phone by QR code and approve signatures and transactions there — wallet requests are relayed to the phone over an end-to-end encrypted OpenLV channel via the hosted bridge, and every returned signature is verified before use.
- **Ethereum Provider**: Sites can request wallet access, signatures, and transactions through the permissioned `window.ethereum` provider.
- **Swarm Provider**: Permissioned `window.swarm` APIs cover publishing, chunks, feeds, signing identities, and messaging. It is the only way a page reaches your Swarm node: requests from web content to the node's local HTTP API (`localhost:1633` and the port Freedom runs it on) are blocked, except a node URL you open in the address bar, and `bzz://` pages are read-only (GET/HEAD). See the [provider reference](swarm-provider-api.md).
- **Radicle Provider**: Permissioned `window.radicle` APIs cover repository data, node operations, signing, and seeding; see the [provider reference](radicle-provider-api.md).
- **x402 Payments**: Approve pay-as-you-browse requests, configure per-origin auto-pay allowances, and inspect payment history.

## Context Menus

Right-click on pages for context-sensitive actions:

- **Page Context**: Back, Forward, Reload (a hard reload — it bypasses the cache, unlike the toolbar Reload button), View Page Source, Inspect
- **Link Context**: Open Link in New Tab, Open Link in New Window, Copy Link Address
- **Selection Context**: Copy selected text; **Search &lt;Engine&gt; for "&lt;selection&gt;"** — searches the selection with the engine configured under **Settings → Search** (built-in or custom), in a new tab, or behind the current one on a Ctrl/Cmd-click. Offered for selections in editable fields too, and withheld whenever the selection cannot be published safely: over a password field (whose "selection" is only the masking bullets), and over any field the browser cannot identify at all — a form control inside a closed shadow root, which no API outside the component can reach.
- **Image Context**: Open Image in New Tab, Save Image As, Copy Image, Copy Image Address. Save and Copy fetch the image again through the window's own session, as the page loaded it, so an `.onion` image goes through Tor and a Tor window's through its own route.
- **View Page Source**: Opens `view-source:` URL in a new tab

## Request Rewriting

- **Automatic Path Rewriting**: When a page is loaded through a loopback gateway URL, absolute paths in its markup (e.g., `/images/logo.png`) are rewritten to stay within the current content base — Swarm (`/bzz/{hash}/`) first, then Radicle (`/api/v1/repos/{rid}/`, served by the internal `radapi://local` handler).
- **Per-Tab Tracking**: Each tab tracks its own content base for correct path resolution.
- **IPFS / IPNS (`ipfs://`, `ipns://`)**: No rewriting arm at all. These are standard schemes served by a custom protocol handler, so the page origin is already `ipfs://<cid>/` and same-origin subresources never reach the rewriter as gateway URLs.
- **Swarm (`bzz://`)**: `bzz://` navigations are likewise served by a custom protocol handler — see [Swarm content retrieval](protocols/swarm.md). The Swarm rewriter arm only applies to the loopback gateway URLs that back a `bzz` content base.
- **Onchain apps (`web3://`)**: No rewriting arm either — the document is read from the contract and served under its own chain-scoped origin, so there is no gateway URL to rewrite.
- **Invalid-Reference Guard**: Requests to `/bzz/` with a missing or malformed reference are cancelled rather than sent to the node.

## Developer Tools

- **Toggle via Menu**: Open the hamburger menu (☰) and click "Developer Tools" (or use `Cmd+Alt+I` / `Ctrl+Shift+I` / `F12`) to open Chromium DevTools for the current page.
- **Per-Tab**: DevTools attach to the active tab's webview; the page's own console output and errors appear there.
- **Browser-Chrome Logs**: Freedom's own renderer diagnostics (navigation, resolution, and node events, each timestamped) go to the browser chrome's console — open **View → App Developer Tools** in a development build to see them.
- **Main-Process Logs**: Main-process output goes to the terminal and the `electron-log` file; see the [development guide](development.md) for levels and locations.

## Internal Pages

Access built-in browser pages using the `freedom://` protocol:

| Page                      | Description                  |
| ------------------------- | ---------------------------- |
| `freedom://home`          | Welcome/home page            |
| `freedom://downloads`     | Download manager             |
| `freedom://history`       | Browsing history             |
| `freedom://links`         | Link behavior test page      |
| `freedom://payments`      | x402 payment history         |
| `freedom://private`       | Private window start page    |
| `freedom://profiles`      | Browser profile manager      |
| `freedom://protocol-test` | Protocol and media test page |
| `freedom://publish`       | Publish files to Swarm       |
| `freedom://settings`      | Browser and network settings |
| `rad://{rid}`             | Radicle repository browser   |

## Settings & UI

- **Settings layout**: Ten entries in Chrome's order — Profile, Appearance, Search, Downloads, Shortcuts, Privacy and security (Ad Blocking, Cookies, Site Permissions and Secure DNS), Networks (Chains, RPC Providers and Name Resolution), Nodes (each node's mode and endpoint, saved as you change them with no Save button; Swarm publishing; and Startup) — then, under a rule, Advanced (the Beta features) and About Freedom (Updates, whose status row names the running version). An entry that holds several sections shows them on one page, each under its own heading; `freedom://settings/<entry>/<section>` (e.g. `freedom://settings/networks/rpc`) opens the entry with that section brought up, and `freedom://settings/networks/<chainId>` opens a chain's own page. Addresses from before this layout (`freedom://settings/rpc`, `/ens`, `/chains/1`, `/startup`, `/experimental`, `/updates`, `/adblock`, `/permissions`) still open the section they named, and the address bar is rewritten to the new name.
- **Search settings**: A search field in the Settings sidebar covers the whole page. Typing filters every section by control label, description and helper line (case-insensitive substring, no fuzzy matching) — including the collapsed **Advanced** text under each network source, so a source is still found by its technical name ("Colibri", "RPC quorum") — and lists each match with the entry and section it lives in (e.g. "Networks › RPC Providers") — so a setting is findable without knowing where it is (a chain's API keys are under RPC Providers, how an Ethereum name is looked up under Name Resolution). Enter, or clicking a result, opens that entry and marks the row it found, opening the Advanced disclosure around it if the match is inside one; Esc clears the field and puts the section you were on back. The Shortcuts section keeps its own search field, which filters only that list. The index is read from what each section has on the page at that moment, so a chain is findable by its own name from the Chains list — but not while that list is replaced by a single chain's own page or by the add-chain form; leaving Chains puts the list, and those rows, back.
- **Theme**: Light, Dark, or System (follows OS preference).
- **Tabs in Title Bar** (Linux only): Use the tab strip as the window title bar. Takes effect after restart.
- **Search**: Choose the address-bar search engine, or add a custom one from an HTTPS URL template containing `{searchTerms}`.
- **Node Auto-start** (Settings → Nodes → Startup): Toggle whether Swarm, IPFS, Radicle, (experimental) Myotis Ethereum/Gnosis, and Tor start automatically at launch (Swarm and IPFS enabled by default; Radicle, Myotis and Tor are opt-in, and Tor's needs Enable Tor under Advanced).
- **Site Permissions**: When a site asks to use your camera, microphone, notifications, clipboard, location, or MIDI devices, a prompt appears under the address bar (Allow / Block, with "Remember for this site"). Dismissing the prompt (Esc or clicking away) denies that one request without recording anything, so the site can ask again — but after three dismissals in a row Freedom blocks that permission for the rest of the session instead of letting the page keep re-asking. Remembered decisions are listed under Settings → Privacy and security → Site Permissions with per-permission, per-site, and remove-all revocation; sites with granted permissions — and sites blocked that way after repeated dismissals — show an indicator icon in the address bar with quick revoke, which lets the site ask again. That indicator lists — and its Remove lifts — what applies in the window you are looking at: a decision made in a private window is lifted there only, and a Remove in a normal window leaves an open private window's own decisions alone. Settings → Privacy and security → Site Permissions stays profile-wide, open private windows included.
- **Pop-up blocker**: A site can open a new tab (`window.open`, a `target="_blank"` link) only right after you click or press a key on the page, and each click opens at most one; Freedom's own pages are exempt. A blocked pop-up shows an icon in the address bar listing what was blocked, with **Open** for each and **Always allow pop-ups on this site**. That allow is a site permission: it shows in the site permissions indicator and in Settings → Privacy and security → Site Permissions, where it is removed, and in a private window it lasts only as long as the window.
- **Links to other apps**: A link a page offers to another application — `magnet:`, `mailto:`, `tel:`, `zoommtg:` and the like — raises the same prompt ("… wants to open magnet: links in <app>"), decided per site and per link type, so allowing `magnet:` never allows anything else. Only a click on the page can raise it, and not from an embedded frame of another site; schemes the browser handles itself, local ones (`file:`), and system handlers with a history of abuse (such as `ms-msdt:`) are never handed to the operating system. Typing such a link into the address bar opens it directly when the system has an app for it.
- **Ad Blocking** (Settings → Privacy and security): Choose filter categories, automatic list updates, and per-host exemptions.
- **Third-party cookies** (Settings → Privacy and security → Cookies): Blocked by default, as Safari, Firefox and Brave block them, so content embedded from another site — an ad, a social button, a tracking pixel — can't set a cookie on one site and read it on the next. An embedded third party neither receives its cookies nor reads or writes them from script. Cookies of the site you are on are unaffected, and so are sign-ins and payments that take you to another site and back, or open it in a pop-up. Partitioned cookies (CHIPS), which a site keeps separately for each site it is embedded on, still work. There are no per-site exceptions: an embedded sign-in that needs its third-party cookies only works with blocking turned off. Changing it takes effect after a restart (the row offers **Restart now**), and it covers every window, private ones too.
- **Secure DNS** (Settings → Privacy and security → Secure DNS): Looks up the sites you visit over DNS over HTTPS, so your network provider can't see which ones they are. **Automatic** (the default) falls back to your network's DNS when the provider can't be reached, so Wi-Fi sign-in pages keep working; **Strict** never falls back, so sites don't load while the provider is unreachable, and names only your local network's DNS knows (an intranet site, a router or NAS name such as `router.lan`, an external IPFS gateway set up by one) don't load at all; **Off** uses your network's DNS. The provider is Quad9 (the default), Cloudflare, Mullvad, or a custom `https://` DNS-over-HTTPS address; the custom one takes effect once a valid address is entered, and until then the previous provider stays in use. A change applies at once. It covers pages in every window (private ones too), internal pages, downloads, favicons and updates, and Freedom's requests to an external IPFS gateway and to ENS CCIP-Read gateways (offchain names). It does not cover the other requests Freedom's main process makes itself, which use your system's DNS: Ethereum and Gnosis RPC providers (ENS lookups included), the chain list, Freedom Agent's AI providers and the GitHub bridge; nor the bundled Swarm, IPFS, Radicle and Myotis nodes, which resolve names themselves. While Tor is running, `.onion` names are never looked up locally: Tor resolves them (and if Tor fails to start they fail rather than being looked up). With Tor off, normal and private windows hold `.onion` requests back (see [Tor `.onion` Access](#tor-onion-access-experimental)), so the name isn't looked up at all. Even in Strict mode, the provider's own hostname (e.g. `dns.quad9.net`) is looked up through the system's DNS, as Chromium has to find the provider before it can use it. And if Chromium's network service crashes, its replacement starts on Electron's defaults: Freedom hands Secure DNS to it straight away, but a lookup made in that instant can still go through the system's DNS. Secure DNS hides which names you look up, not which IP addresses you connect to, and the site's hostname still shows in the TLS handshake unless the site supports Encrypted Client Hello.
- **Shortcuts**: Search and remap browser commands with conflict detection and per-command reset.
- **Networks**: Configure chain endpoints (Chains), keyed providers (RPC Providers), and ENS verification behavior (Name Resolution).
- **Advanced**: Enable Identity & Wallet (Beta), Enable Tor (.onion access) (Beta), Route IPFS through Tor (Beta), Route Radicle through Tor (Beta), Don't announce what I seed (Beta) and Allow seeding from private windows (Beta) — the experiments, and nothing else. The rows that used to sit beside them live with their subject: Show IPFS load progress in the status bar under Appearance, Swarm publishing (whether this profile's node can publish, with a button into the publishing setup) under Nodes, and Start Tor when Freedom opens with the other startup toggles under Nodes → Startup. The Tor rows are hidden on builds that bundle no Arti binary — a source build that skipped `npm run tor:download`, or a Windows release cut before Windows Arti bundling landed (see the Tor section above) — unless Enable Tor, Route IPFS through Tor or Route Radicle through Tor is already on, so each can still be turned off. Radicle is no longer experimental — it is configured under **Settings → Nodes**, including its Startup toggle, while its Tor route, whether it announces what it seeds, and private-window seeding sit in Advanced.
- **About Freedom / Updates** (Settings → About Freedom): shows the running version, what the updater is doing (checking, downloading with a progress bar, size and speed, ready to install, up to date, or a failed check), when it last checked, a **Check now** button and — once an update has downloaded — **Restart to update** (**Install update and close** on a named profile, which Freedom can't relaunch into after installing). The toggle turns the automatic checks (at launch and every six hours) on or off; **Check now** works either way. Updates install only when you ask: the download runs in the background, the restart is yours. A copy that can't update itself — a development checkout, a Linux build that isn't the AppImage or an installed `.deb`/pacman package, or a second open profile while another one is already handling updates — says so in place of the button. The same state drives the hamburger menu's update row: **Checking for Updates…**, **Downloading Update…** with a percentage and a thin progress bar, then **Restart to Update** with a dot on the menu button itself so a staged update is visible with the menu closed; a failed or unavailable check shows as **Failed** / **Unavailable** next to **Check for Updates…**, and clicking an unavailable one opens Settings → About Freedom to say why.
- **Protocol Icons**: Address bar shows Swarm (hexagon), IPFS (cube), onchain app (Ethereum diamond), Radicle (seedling), or HTTP (globe) icon based on current protocol. When a page also has a resolution/provenance trust status (a resolved Ethereum name, a `web3://` app whose retrieval was verified, or a `bzz://`, `ipfs://` or `ipns://` page's content label), the trust shield takes that slot instead — so onchain apps normally show the shield and fall back to the diamond only when no provenance is available. A name's shield reports how the _name_ resolved; how its content was retrieved is a line of its own in the popover, below the hash: "Content verified by Freedom" (every byte checked against the hash, CID or name's record), "Content verified; latest version as reported by your node" (a Swarm feed or an IPNS name: checked against an update its owner signed, while which update is the latest is the node's word), "Content retrieved by Freedom's node" (the bundled nodes, which check what they retrieve themselves) or "Content not verified: served by your external node as is". A page opened by its hash or CID shows its content label as the shield and the popover's status. The label is the page's own: what the page loads afterwards (images, scripts, frames, its own requests) doesn't change it. A page Freedom couldn't load has none, and so does a page the site's service worker answers in Freedom's place, even at an address that had a label before.
- **Hamburger Menu**: Access browser features (Profile submenu, New Tab, New Window, New Private Window, New Tor Window, History, Zoom, Print, Developer Tools, Settings, About Freedom, and the update row described under About Freedom).

## Error Handling

- **Friendly Error Pages**: Clear error messages with the original URL preserved.
- **Profile-Aware Radicle Errors**: Opening `rad://` while Radicle is disabled for the profile shows "Radicle Disabled for This Profile" and points to **Settings → Nodes**; opening it while the node is stopped shows "Cannot Connect to Radicle Node" and points to the Nodes menu.
- **Retry on Reload**: Pressing reload on an error page retries the original request.
- **Graceful Degradation**: Navigation errors don't crash the browser.


### Experimental Claude subscription connection

The Agent's Anthropic setup also offers an installed Claude Code connection for
Pro, Max, Team and Enterprise subscriptions. It uses the CLI's existing login and
Freedom's normal tools, approvals, helpers, codemode and conversation UI. Organization
policies apply, and organization scripts may run outside Freedom's approval controls;
this is disclosed before connecting and in the connection settings. See [setup and qualification](agent-claude-subscription.md).

### Experimental custom AI connections

**Settings → AI → Add provider → OpenAI-compatible** connects a custom Chat Completions
endpoint using an optional API key. Models can be discovered or entered manually;
multiple connections appear independently in the model picker. Saved keys are
encrypted, and model limits/capabilities can be configured in connection settings.
After connecting, an optional compatibility check tests streaming chat and a
synthetic tool round trip for the selected model. It discloses possible token
charges and allows retrying or continuing despite failure. Privacy guarantees
remain unknown unless independently established. See
[setup and qualification](agent-openai-compatible-spike.md).

# Ant chain transport through Freedom

Freedom runs Ant v0.5.81 as a separate `antd` process. The host callback added
in ant#77 is for embedded FFI consumers; the daemon can already use an HTTP
JSON-RPC endpoint. The main-process Swarm service therefore owns a private
loopback bridge to Freedom's chain data. No native patch, dependency
upgrade, renderer capability, or public IPC channel is needed.

Chain data runs in the core (freedom-core design 0005): the bridge's reads and
broadcasts are `chain.*` requests through main's drivers
(`src/main/networks/chain-data.js`), and the core routes them by the rules
below, which it ported from the JS chain-data router it replaced (its replay
vectors pin the two equal, against the router at freedom-browser fb540328).
Ant's log scans go as the core's `ant_scan` profile, which carries the
bridge's ranking, range caps and exclusions. A
broadcast whose outcome is uncertain (it may have been sent) gets the bridge's
reconcile reply; a refused one, the node's error.

## Routing and authority

Every bundled daemon start receives a fresh `127.0.0.1` ephemeral port and a
256-bit random URL capability. Both `--gnosis-logs-rpc-url` (startup discovery)
and `--gnosis-rpc-url` (normal reads and transaction broadcasts) point at that
endpoint: there is no browse-only mode, so the node can always buy storage and
settle. The bridge forwards a signed Gnosis transaction only when
`src/main/swarm/node-spend-policy.js` lets it through: within a storage
purchase the user approved in the approvals panel, each part within its own
ceiling, while that purchase's write runs; from the buy's answer, only what is
left of its deposit and fees, for the node run that approved it and its
chequebook, through the batch's propagation until it settles, expires, the
node stops or restarts (whatever the phase), or Freedom shuts down. A budget
retired that way stays retired: a broadcast that fails afterwards gives
nothing back; Ant's own chequebook refill
within the weekly limit set in the panel (none by default), counted against a
record kept with the profile; or a value-free chequebook deploy, cheque cash or
withdrawal. Anything else is refused with `-32003` and never sent. An
admitted transaction counts at once; if its broadcast is refused or sends
nothing, the admission is given back, while an uncertain one stays counted
(and Ant v0.5.81, which takes the bridge's uncertain reply `-32002` as an RPC
error without polling for a receipt, answers the write with a 502 that the
setup service reads as sent but unconfirmed). Freedom
writes no chain RPC URL into the YAML config at all; the capability is never
persisted. External, disabled and reused nodes are not reconfigured.

The bridge fixes the chain to Gnosis (100) and accepts the nine methods Ant's
chain module issues. It forwards eight of them (seven reads plus
`eth_sendRawTransaction`) with the original params and JSON-RPC id, and
answers the ninth, `eth_chainId`, itself (`0x64`): Ant v0.5.58+ keys its saved
wallet scan by the chain id and asks for it before every scan. Reads
follow the network's configured policy (default Myotis → Colibri → RPC quorum
→ direct RPC), with one exception: `eth_getLogs` never reaches Colibri, for
Ant or any other caller (Colibri's capabilities, below). Colibri proves that each log it returns is real,
not that none is missing, and the public Gnosis RPCs behind it cut a large log
answer short without an error, so a partial answer would come back marked
verified ([#496](https://github.com/solardev-xyz/freedom-browser/issues/496)).
(Its verification used to run on the main thread too, where a wide log range
froze the whole browser for 20-30 s; since
[#495](https://github.com/solardev-xyz/freedom-browser/issues/495) it runs in a
worker thread.) A page's `eth_getLogs` therefore comes back `verified: true`
when RPC quorum agrees and `verified: false` only when it falls through to
direct RPC. Ant's log scans follow the same order without Myotis and Colibri:
the RPC quorum verifies every span it can, and a span no quorum is known to
serve goes on to direct RPC, one endpoint, unverified (below). Ant's reads are
background work: they use Myotis only when its single in-flight slot is idle
and never queue for it, so the node's polling cannot push interactive
wallet/app reads into queue-full fallback.

### What each source can serve

The core keeps one capability descriptor per read source (design 0005,
Methods and sources; the JS router's `SOURCE_CAPABILITIES`,
[#497](https://github.com/solardev-xyz/freedom-browser/issues/497)) and
consults it before trying a source:

|                             | Myotis            | Colibri                          | RPC quorum           | direct RPC           |
| --------------------------- | ----------------- | -------------------------------- | -------------------- | -------------------- |
| never serves                | filters, `web3_*` | filters, `web3_*`, `eth_getLogs` | filters, `web3_*`    | —                    |
| `eth_getLogs` span          | —                 | 10,000 (upstream; unused)        | learned per endpoint | learned per endpoint |
| log answer may be cut short | —                 | yes                              | yes                  | yes                  |
| cost                        | serialized        | proof                            | fan-out              | single               |

- **Methods.** A source that never serves a method is left out of that
  request before routing starts, together with the request's own exclusions
  (the Ant profile's); an error names both as `excluded for this request`.
  The exclusions are caller policy (Ant's log scans leave out Myotis and Colibri), the
  descriptor is the source's capability. Filters (`eth_newFilter` and its
  siblings) live on one node and `web3_*` answers describe one node, so only
  direct RPC serves them. What depends on the request rather than the method
  is still refused by the source's adapter and reported as that source's
  failure: Myotis serves only the methods its addon version implements, at
  `latest`, without state overrides or blob fields. Since v0.1.13 it takes the
  whole call object and refuses a malformed or contradictory one itself; that
  refusal (`-32602`), an infeasible call or estimate (`-32000`) and a rejected
  send end the request like a revert does rather than moving to the next
  source.
- **Limits.** The quorum and direct RPC ask a range-capped log scan only of
  endpoints whose learned cap covers its span (below). Colibri's upstream cap is recorded but
  not consulted while `eth_getLogs` stays off Colibri.
- **Cost.** Myotis is serialized (one native read per chain at a time), so
  background callers such as Ant take it only when idle and never queue.
  Colibri verifies proofs in freedom-colibrid, at most three processes
  browser-wide.
- **Cut-short log answers.** For a source marked as possibly cutting a log
  answer short, the core checks each `eth_getLogs` answer over a numeric
  block range at least 2,000 blocks wide whose logs all fall in the last
  1,000 blocks of the range: the shape #496 measured on 2026-10-04, where
  `rpc.gnosischain.com` and `gateway.fm` both answered a query matching more
  than ~50k logs with only the latest ~474 blocks' logs and no error. A
  genuinely sparse answer looks the same (a wallet funded minutes ago, scanned
  from the token's deployment), so the shape alone fails nothing: the same
  source is asked once more for the blocks before the oldest returned log. Any
  log there proves the first answer incomplete, and the request fails at once
  with `-32005 query matched too many logs ...; narrow the block range`; no
  later source is asked, since the RPCs behind it cut the answer the same way.
  Ant ranks that as a range limit and, for a window wider than one block,
  halves it until the answer is complete; at one block it keeps its progress
  and retries later. An empty or failed check accepts the answer as before. A range
  ending at a tag (`latest`) is not checked: its end is unknown without
  another request. The cut depends on how many logs match, not on the span, so
  a window Ant halved after one such error is checked the same way; only a
  range under 2,000 blocks goes unchecked, since all its logs fall in the last
  1,000 blocks whether or not it was cut. A failed check is not counted
  against the endpoints: it neither cools them down nor bounds their span.
  An answer direct RPC gives a log scan is checked the same way, against the
  endpoint that gave it.
- **Answer size.** Main reads an RPC answer for the core only up to the
  cap the core sets for it, and never parses it. An Ant log scan's
  `shell.rpc` carries `max_bytes` 4 MiB (`ant::LOG_SCAN_MAX_RESPONSE`,
  freedom-core #771), as main's router caps a scan's answer since #1650;
  every other chain read keeps 18 MiB (design 0005, Transport, deviation
  `response-caps`).
  Ant v0.5.81's scan for batches another address paid for matches about
  44 MB of logs, which froze the browser for over a second while the JS
  router parsed and re-encoded it on main's thread
  ([#1650](https://github.com/solardev-xyz/freedom-browser/pull/1650)); here
  it is never parsed. An answer within the cap is parsed once in main, as
  the core's reply, and encoded once by the bridge.
  - **Streamed bytes only.** The chain thread's `shell.rpc` executor
    (`chain-shell.js`) fails a reply only once the bytes it has received
    pass the cap, as main's router (`readBoundedJson`) does: it may read
    the chunk that crosses, then drops the download. A `Content-Length`
    over the cap is not refused at the headers, for scans, other chain
    reads and direct broadcasts alike, so an answer crosses where it does
    on main. Naming, the endpoint check and Colibri keep their header check.
  - **A scan's answer over 4 MiB** is the endpoint's
    `OversizedResponseError` the moment it crosses, as on main:
    `-32005 Chain request failed: response size exceeds 4194304 bytes;
narrow the block range`, in the same words at one block. It ranks as the
    request's (a range limit, below), not as a cap learned for the
    endpoint, since the size depends on the filter. It ends that member's
    answer only: the quorum or Direct can still serve another member's logs
    or `[]`. When the refusal is what reaches Ant, the bridge passes it on as
    it is; Ant halves a window wider than one block, and at one block keeps
    its progress and retries later. Every other choice is main's too:
    served spans, votes, a round's end and the members it cuts, Direct's
    eligibility and reuse, cooldowns, caps and the kept error.
  - **JSON-RPC ids as wide as main's.** Endpoints echo the id, so it counts
    toward the 4 MiB. A scan's id, its truncation probe's included, is 13
    digits, as main's `Date.now()` is, so an answer crosses 4 MiB where it
    does on main.
  - **Other reads** over 18 MiB fail with the core's `The RPC answer is too
large`, a source failure. A core result whose encoded reply is over the
    bridge's 16 MiB reaches Ant as `Chain response exceeds bridge limit`.
  - **The truncation check fails closed, as on main.** A probe answer over
    the scan's 4 MiB is earlier logs, so the answer it checks is cut short:
    from Direct that fails the request as logs found, and through the
    quorum it is one vote, so it takes m members. Any other failed probe,
    or an empty one, still accepts the answer. Only a scan's probe has the
    4 MiB cap, so only there is a probe over it earlier logs. For every read
    the check's votes group by whether the earlier blocks hold logs, as
    main's `oversizedVotes` does: any non-empty lists are the same vote, two
    different lists included, and for a scan so is a probe over 4 MiB. A
    default read's probe over 18 MiB stays a failure.
  - **Narrowing can lose logs an answer over the cap held (known limit,
    shared with main).** For the same endpoint events in the same order,
    the core's answer to Ant is main's, and so are main's gaps (freedom-core
    #767, freedom-browser
    [#1653](https://github.com/solardev-xyz/freedom-browser/issues/1653)):
    beside an answer over the cap, another member's stale `[]` can be
    reused; another answer can be served at once, without the logs the
    answer over the cap held; and narrowing after the refusal can reach a
    truncated or stale answer, and lose those logs.

### Log scans: the quorum where it can verify, direct RPC beyond it

Ant finds its batches and chequebook by scanning the wallet's xBZZ `Transfer`
logs (`eth_getLogs`), and re-reads everything it finds (owner, balance,
factory, issuer) with ordinary verified reads. A log it never receives is the
one failure it cannot detect: a missing chequebook transfer would make it
deploy a second chequebook. So the RPC quorum verifies every span it can
(each endpoint within its learned cap), and only a span no quorum can verify,
a wallet's first scan or a catch-up after a long time offline, takes one
endpoint's word, through direct RPC (the next section). The core's `ant_scan`
profile leaves out Myotis and Colibri: Myotis serves no logs, and Colibri
proves the logs it returns but not that none are missing (its completeness
proofs did not answer on the Gnosis prover, #484). The quorum's and direct
RPC's budgets are widened to 30 s for these scans, since a full-history
answer can take seconds. Ant itself hangs up on any chain request after 30 s
since v0.5.80 (`RPC_REQUEST_TIMEOUT`, freedom-hq/ant#343) and halves its log
window on that as on a range limit, so a scan that spends the quorum's budget
and then falls through to Direct is past Ant's own deadline by then. This
happens when a hung member makes the quorum time out; the quorum may take two
budgets' worth of rounds before Direct is asked,
so a lower budget alone would not bring Direct's answer back in time. It is a
known limit of v0.5.80, left unretuned until measured.

Public RPCs cap the block span of one `eth_getLogs` differently (measured for
#484: `rpc.gnosischain.com`, Tenderly, serves the full history; the
`gateway.fm` and `swiftnodes` hostnames are the same backend; publicnode and
dRPC's free plan serve 10,000 blocks). The core learns each endpoint's cap
from the number its refusal names (the profile's cap reading, main's
`logScanRangeCap`; a range limit without one bounds the span it was asked), in memory only, for 30
minutes, after which the endpoint is asked again. Wordings change: on
2026-11-09 publicnode's Nethermind backend refused with "Logs request reads
50001 blocks without the log index, over the maximum of 10000 per request",
which was not read as a cap until #596, so every window Ant doubled
past it was refused by publicnode again rather than by the core at once.
dRPC's free plan then refused anything over about 100 blocks with HTTP 400,
which counts as an endpoint failure (a 30 s cooldown, below), not a cap. Two
refusals are not read as block-range caps:

- an upstream `query timeout` reply bounds the endpoint below the span it timed
  out on for 30 s only: a busy server is no range limit to hold every later
  scan window to for half an hour;
- a cap on results, logs or response size (`query returned more than 10000
results`) is not learned at all. It depends on the filter, not on the
  endpoint, so a sparse filter over the same range is still asked. Ant still
  halves the window it was refused.

A scan asks the first `k` endpoints whose cap covers its span. If that round
fails, the endpoints it just learned about are taken out (capped, or cooling
down for 30 s after a hang, refused connection, throttle or other endpoint
failure). While endpoints not asked yet can serve the same span and could
still make a quorum, the next round asks only those: an endpoint that answered
is not asked again, and its answer counts as a vote the new ones can agree
with. The rounds share two quorum budgets (60 s for Ant's scans), so behind a
long list of capped endpoints two full-history ones are still found and
compared, and three endpoints that disagree do not stop a fourth from
settling it, before anything unverified is accepted. When none can, a span
no quorum is known to serve goes on to direct RPC if it follows the quorum in
the read order (the default; next section). A span is known to be served once
`m` endpoints have answered one at least as wide (and named no smaller cap
since); every member that answered in the failed request counts, so two that
disagree always do. Such a span is never handed to direct RPC: when its
quorum fails, it is refused exactly as in a read order without direct RPC.
In that case, or when no single endpoint serves the span either, Ant is told the widest span that can still
be served, as `-32005 query exceeds max block range N`, without any endpoint
being asked, and halves its window towards it. Only when nothing can serve any
span does Ant get an error it does not halve on, and it resumes the scan later
from its saved progress.

Ant doubles its window after every answer, so a scan read window by window
meets one such refusal per window. The bridge logs a refusal that names the
query's size (the core's own, or an endpoint's) at verbose, like the reads
themselves, as `eth_getLogs window too wide`. Every other `eth_getLogs`
failure stays at warn, and a scan that fails anyway is logged by Ant itself
(`rediscovery scan failed`).

**A source is required.** A read order that leaves out both `quorum` and
`direct`, or one without `direct` and fewer Gnosis RPC endpoints than the
quorum size `m` (default 2 of `k` = 3), cannot complete Ant's log scans at
all: every `eth_getLogs` fails (`No chain source left` / `RPC quorum needs m
endpoints`), Ant ends the scan and retries it later, and its postage batches
and chequebook are not found until the configuration changes. Ant's other
reads and broadcasts are not affected. The bridge logs `eth_getLogs has no
source for Gnosis` once per node start when this happens. With `direct` in
the read order a single custom Gnosis RPC answers every scan, unverified.

### A wide first scan: one full-history RPC, unverified (#596)

Behind the default endpoints no quorum can verify a wide span: the keyless
RPCs that serve a wallet's whole xBZZ history in one request
(`rpc.gnosischain.com`, `gateway.fm`, `swiftnodes`) all run on one Tenderly
backend, so two of them agreeing would be no independent check, and the
independent ones stop far short of it (publicnode at 10,000 blocks, 50,000 at
its gateway; dRPC's free plan at about 100, measured 2026-11-09). Ant's first
scan of a wallet, from the token's deploy block to the head (about 32 million
blocks), read window by window through the quorum, took 49 minutes and 8,148
`eth_getLogs` requests from Ant in the real app (2026-10-05, bundled antd
v0.5.59). Blockscout's log index was the second full-history source that made
it 2.4 seconds (#529) until it began answering scripted clients with a
Cloudflare challenge (HTTP 403) on 2026-11-06, and its keyed API would mean
one key shared by every install. So such a span now takes one endpoint's word:

1. The quorum tries first, as for any span. Its round asks the first `k`
   endpoints that may serve the span and learns from their refusals: with the
   defaults `rpc.gnosischain.com` answers, publicnode refuses and teaches its
   cap, dRPC fails over HTTP 400 and cools down. No two answers agree.
2. No quorum can verify the span, and direct RPC follows the quorum in the read
   order, so the core goes on to direct RPC instead of refusing the span.
   A member's answer is reused: the endpoint is not asked twice. Without one,
   direct RPC asks the endpoints in registry order, skipping any whose learned
   cap is below the span (in practice it asks `rpc.gnosischain.com`).
3. Ant gets the whole history in that one answer, source `direct`
   (`verified: false`), checked for the cut-short shape above. Once the caps
   are known, a wide span skips the quorum round and goes straight to direct
   RPC.

An endpoint's refusal that teaches the core its block-range cap does not
end the request (see the ranking rule below): another endpoint may serve the
span. The core's own refusal, when nothing in the read order can serve the
span, does.

Every span a quorum serves stays verified: a routine scan of the blocks since
the last start is within what two independent endpoints serve (10,000 blocks,
about 14 hours of Gnosis). When that quorum fails (its members disagree, or
two are down or hanging), the scan is refused and Ant retries it later; one
endpoint's word never settles a span two endpoints have been seen to serve,
so an endpoint leaving out a log cannot win against one that lists it. Until
two endpoints have answered a span that wide in this run (right after a
start, with the others already down), a failed quorum still goes to direct
RPC, as for a wide span. A catch-up after a longer time offline is a wide span
too.

**What is trusted.** Ant re-reads every batch and chequebook it finds through
verified reads, so an endpoint that adds a log cannot mislead it. One that
leaves a log out can: a batch Ant does not find can make publish setup offer
storage the wallet already owns, and a chequebook it does not find makes it
deploy a second one; the first one's deposit then has to be withdrawn by
hand. That is the trade for a first scan in seconds; with Gnosis's own RPC
answering, it is a small one. A Gnosis read order without `direct` keeps
every scan verified, window by window, at the old speed. Settings only
reorders the sources, so that takes editing `network-config.json`; dragging
"One server, unchecked" above the quorum sends every scan to one server.

**What the endpoint learns.** The same filter a quorum member received before:
the node's wallet address, the xBZZ token and the block range. Nothing goes to
Blockscout any more. Freedom does not pass ant#143's
`--gnosis-unverified-logs-rpc-url`: Ant treats the bridge's answer as its
logs source, so the unverified answer needs no second route in Ant, and Ant's
confirmation of an unverified read could only finish with a second
full-history source, which the defaults no longer have.

### Which error Ant sees: one ranking rule

Ant's `scan_logs` halves its `eth_getLogs` window when the error text matches
one of its `is_range_limit_error` needles (a range limit or `query timeout`)
and abandons batch/chequebook recovery on anything else. Since v0.5.80 a text
that also names a rate limit (`rate limit`, `too many requests`, `per second`,
…) is not a range limit to Ant either, so the bridge's `query timeout` rewrite
drops such a text rather than carrying it. Behind multi-source
routing, several endpoints fail in different ways for one request, so the
core applies a single rule to the Ant profile's log scans (ported from the
bridge's `rankLogScanError`, which the bridge still uses to word the error
that reaches Ant):

1. **Rank each failure by how useful it is to Ant.**
   - _Range limit_ (highest): an endpoint answered with a JSON-RPC error whose
     text matches Ant's needles _and_ names the query's size (its block range,
     result count or response size), e.g. `-32005 query exceeds max block
range 50000`, `query returned more than 10000 results`, `response size
exceeded`. It depends on the query, not the endpoint. Ant's needles alone
     are too broad to decide this (`limit`, `exceed`, `more than`), so a coded
     reply that matches them without naming the query's size is at most a
     possible range cap (below). A block-range limit the core learns as that
     endpoint's cap is the endpoint's limit rather than the
     query's, and another endpoint may serve the span, so in a range-capped
     scan it ranks as a possible range cap; the core's own refusal, once no
     source can serve the span, is the range limit that ends the request.
   - _Timeout_: a client timeout (`RPC query timeout after Nms`), a source
     deadline (quorum) or an upstream `query timeout` reply. Ant
     halves on it too, but another endpoint or a longer attempt may answer.
   - _Possible range cap_: any other coded reply whose text matches Ant's
     needles and names neither a throttle nor a lagging endpoint, e.g. a cap
     worded outside the list above (`-32005 query exceeds limit of 10000
logs`, `ranges over 10000 blocks are not supported`) or EIP-1474's
     ambiguous `-32005 limit exceeded`. It may be a throttle, so later
     endpoints are still asked, but no endpoint-dependent failure replaces
     it: if nothing better turns up Ant gets it with its code and text and
     halves, as it would against that RPC directly.
   - _Endpoint-dependent_ (lowest): everything else, which Ant cannot act on:
     `-32601` method not found, `-32603` internal error, rate limits and
     throttles (`-32005 rate limit exceeded`, Infura's `-32005 project ID
request rate exceeded`), an endpoint behind the chain head (reth's `block
range extends beyond current head block`, Erigon's `... is beyond latest
executed block N (node is still syncing)` — they name a range but a synced
     endpoint may answer), HTTP 429/5xx, transport failures, a source that is
     not ready or does not serve logs. If such an error is what finally
     reaches Ant, the bridge keeps its code and text, except that a
     recognised throttle, or a source/transport failure with no JSON-RPC
     code, whose text would match Ant's needles is replaced with `endpoint
unavailable`, so Ant does not halve its window on a throttle.
2. **Keep the most useful failure seen so far**, across the quorum's members
   and rounds and direct RPC's endpoints. A later
   failure replaces it only if it ranks strictly higher, so a range limit
   survives a later timeout or 429, a timeout survives a later `-32601`, and
   a possible range cap survives a later 429 or refused connection.
   The one exception is timeout by timeout: the later one replaces the
   earlier, since it is the attempt that actually ended the request.
   When every source fails Ant gets the kept error object itself, with its
   original code and text (URLs redacted, see below). If nothing better than
   endpoint-dependent was seen, the usual aggregate error is reported and Ant
   gives up, as it would against a single failing RPC.
3. **Only a range limit ends the request early.** As soon as one is seen and
   the quorum can no longer agree on a result, the quorum stops. Direct can
   still serve the span where main's rules allow it (reusing an answer a
   member gave, for one); otherwise Ant gets the range limit within the time
   of that answer. Any other failure leaves the quorum
   waiting for its remaining members, up to its budget.

Only `eth_getLogs` is ranked. Ant's other reads and all wallet/app reads and
broadcasts go without the Ant profile, so the ranking above, and its early end
on a range limit, don't apply to them. Since cored 0.50.0 (freedom-core #711,
design 0005's Quorum), `eth_call` and `eth_estimateGas` keep what a quorum's
members said, Ant's and every other caller's, in two cases:

- **A shared revert** (deviation `revert-agreement`), only for a verifying
  quorum (m > 1): m members that report the same eligible contract error within
  the round's verification window (code 3, or a node's revert code with
  ABI-encoded data; the same code and the same bytes) are the quorum's answer.
  The read fails with that revert and its data, the other members are
  cancelled, and no later source is asked. With m = 1, or past the window, a
  revert stays a member failure, as before.
- **No result** (`member-errors`): where the round ends without one, an
  eligible member's JSON-RPC error (an integer code, at most 2 KiB, and no
  revert: no data, no code 3, no "revert" in its text), the last such in
  registry order within the round, becomes the read's error with its code,
  unless a later source has its own. So "insufficient funds" reaches Ant as
  itself.

For every other read a quorum member's own error still never replaces the
aggregate "all chain sources failed" error, and a broadcast reports the last
endpoint's error. A broadcast
whose outcome is uncertain reaches Ant as the bridge's own reply, `-32002`
"Broadcast outcome uncertain; reconcile the signed transaction", whatever the
endpoint said. One change does reach every direct/quorum caller:
an RPC client timeout now reads `RPC query timeout after Nms` instead of the
platform's `AbortError` text (its `failureKind` is still `timeout`, so adaptive
routing is unaffected).

Broadcasts use the separate configured broadcast policy and
require an already-signed, chain-bound Gnosis transaction. Ant retains signing;
this endpoint cannot sign, unlock an account or send an unsigned transaction.

This PR is independent of Myotis v0.1.12 / PR #416. Main's v0.1.11 adapter can
serve latest balance, nonce and contract-call reads; logs, receipts, code and
block numbers proceed to later sources. Historical Myotis log-index seeding is
not implemented here. A working bridge does not make every response
cryptographically verified: source-only log entries distinguish `myotis`,
`colibri`, `quorum` and `direct`, and the bridge adds no new UI trust badge.

An unavailable source is handled by the core's routing. Exhausted sources
return an error, never fabricated empty logs, zero balance or absent receipts.
Genuine error codes and hex revert data are preserved. The upstream error text
is forwarded to Ant (never logged by the bridge) with URLs replaced by `[url]`,
control characters removed and length capped at 500 characters: Ant's
`scan_logs` halves its `eth_getLogs` window only when that text matches a
range-limit or `query timeout` pattern, so replacing it with a generic message
would abort batch/chequebook recovery on a range-capped RPC. A direct per-URL
client timeout and the bridge's own deadline both report `query timeout` for
the same reason, and a log-scan timeout worded without it (a source deadline)
is prefixed with `query timeout` by the bridge. In particular `-32000` remains an error on this ordinary HTTP
transport. The special FFI callback interpretation of that code does not apply.
The bridge adds no independent transaction retry. An uncertain broadcast must
be reconciled using the original signed transaction, not signed again.

## Lifecycle and access

Stop, unexpected child exit and spawn errors revoke the listener. Stop during
asynchronous startup closes the late bridge instead of spawning a daemon.
Restart creates a new capability. A failed listener bind is surfaced through
the existing Ant startup-error state, not a silent bypass of configured policy.

Requests require the exact loopback Host and secret path, JSON POST and no
Origin or Fetch Metadata. There is no CORS response or OPTIONS support. Batch
requests and notifications are refused. The bridge bounds bodies at 256 KiB,
responses at 16 MiB (an RPC answer reaches the core only within 18 MiB, a log
scan's within 4 MiB, see _What each source can serve_ above), active requests at eight, connections at 32 and request
lifetime at two minutes. A request past the eight active ones waits in a
first-come, first-served queue of at most 16 for at most 10 s, and gets the
next free slot (#1587: Make Bigger and Keep Longer ask Ant for 13 quotes at
once). A request that finds the queue full, or waits its 10 s out, is refused
with 503 `{"error":"Chain bridge busy"}`, which Ant reports as "unknown RPC
error" and does not retry. Connections past 32 are dropped by Node unanswered.
Each request holds its own connection, so 32 leaves room for the 24 running
and waiting plus a few to carry refusals. Refusals are logged at warn, the
first at once and the rest of a 10 s window as one line with a count per
reason, for example `[Ant chain] Refused 6 requests: 5 queue full, 1 too many
connections (8 running, 16 waiting at most)`. The 10 s wait sits inside Ant's
30 s per-read timeout, but Freedom's 30 s quote timeout (`QUOTE_TIMEOUT_MS`)
covers about seven reads, each of which can wait in the queue. An active slot
stays occupied until its routed work settles, even if its client has
disconnected; a queued request whose client disconnects leaves the queue and
is never routed. Abort prevents further source fallback;
direct HTTP requests are cancelled. Already-running native/Colibri operations
may settle later under their own bounds; a submitted transaction cannot be
recalled by closing the connection.

Every answer closes its connection (`Connection: close`), so Ant opens a new
loopback connection per request. Ant's HTTP client keeps idle connections for
90 s and reuses them. Under the 1 s keep-alive the bridge used before, a
request Ant sent just as the bridge dropped the idle connection was reset.
Ant then gave up the funding step it was waiting on, after the step's
transaction had been sent (#992, freedom-hq/ant#253).

The URL is excluded from the manager's startup log. Child output is buffered by
line before capability redaction (a line over 64 KiB is redacted, then cut with a `[truncated N chars]` marker
rather than dropped), including when
a token is split between chunks. antd's own error answers quote the URL a
chain request failed on, so `ant-storage-api.js` redacts the capability from
them before they reach the setup screen or main's log. URLs, request params and signed transactions
are never logged by the bridge. A process with access to the user's process
arguments can still obtain the capability; it is a boundary against websites
and accidental local access, not hostile software running as the same user.

## Validation

`ant-chain-bridge.test.js` exercises the HTTP boundary with real loopback sockets:
authorization/Origin/Host checks, request limits, exact forwarding, source
reporting, error/revert propagation, broadcast restrictions, cancellation,
capacity and split-log redaction. Manager tests cover starting the daemon with
its write-capable chain transport, close, bind/spawn failure and stop during
startup. The routing behind the bridge is the core's, tested there:
freedom-core's replay vectors (`vectors/chain-replay.json`) hold it to the JS
router's, recorded from that router at freedom-browser fb540328. Their
`cancel-*` cases cover cancellation preventing later fallback or a second
direct broadcaster, and about a hundred are Ant's: the
`ant-scan-*` cases pin the log-scan routing with the bridge's own options and
error ranking over a read order without direct RPC (the ranking rule as a
matrix of quorum members, all, two or one of three, × error class,
arrival-order cases, the PR #419 review findings, the range caps replayed
through Ant's halving, and the `silent truncation (#496)` cases); the
`ant-direct-*` cases, main's since #1148, replay the default read order with
the endpoints measured on 2026-11-09: a wallet's first scan in one request
answered by direct RPC, a narrow span still verified, the rounds of a quorum
over many endpoints, and a span the quorum serves never settled by direct RPC.
The core replays them all on a virtual clock, and this repo's
`src/main/core/chain-replay.integration.test.js` runs them through main's
drivers and executors against a real core.

The live check uses a newly generated, unfunded temporary managed profile,
real Electron, Ant v0.5.45 and checksum-verified Myotis v0.1.11 / ABI 29. No
existing user profile is touched and no transaction is submitted. The first
probe observed Ant's normal `chain init in progress` response; the completed
probe waited for `chainReady`, then exercised `/wallet`, `/chainstate` and a
stop/restart. See the PR for measurements and current test results.

### macOS arm64 observations, 2026-09-25

The completed live run used the actual managed daemon, not an external node.
Startup log scans (`eth_getLogs`) and `eth_blockNumber` went through Colibri
(log scans no longer do since PR #494; see _Routing and authority_).
`/wallet` returned HTTP 200 in **699 ms** using Colibri balance/contract calls;
`/chainstate` returned HTTP 200 in **436 ms** using Colibri and RPC quorum.
After stop/start, `/wallet` again returned HTTP 200. The whole campaign,
including verified native retirement, finished in **7.406 s**.

Myotis v0.1.11 / ABI 29 was still recovering from a stale anchor with
`quorum-unavailable`. Thus this run qualifies fallback while Myotis is
unavailable; it is **not** a live Myotis-served Ant-read claim. That path is
covered by the routing and bridge tests. No light-mode purchase/deposit or live
broadcast was performed. Broadcast validation and failure handling use
locally generated test transactions and a mocked broadcaster.

Original local log SHA-256:
`aaa168e0f50afb9a2fbadd815909cef84cd74a937c92693309cfbfd83837d768`.
The temporary driver and logs are not committed; the repeatable transport and
lifecycle checks live in the test files above.

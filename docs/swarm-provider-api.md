# Swarm Provider API (`window.swarm`)

**Spec version:** `1.0` (the `specVersion` returned by `swarm_getCapabilities`)

`window.swarm` lets a web page publish to Swarm, read and write chunks and
feeds, sign with a publisher identity, agree keys with the site's own
encryption key, send and receive PSS/GSOC messages, open content shared with
the user's node through ACT, and fund storage for the user's node, all
through the user's own Swarm node, with per-origin consent.

It is the only way a page reaches the node. Requests from web content to the
node's local HTTP API (`localhost:1633` and the port Freedom actually runs it
on) are blocked, and `bzz://` pages are read-only (`GET`/`HEAD`). Raw Bee
routes such as `fetch('/chunks/<ref>')` are not exposed on desktop; use
`swarm_readChunk` / `swarm_readSingleOwnerChunk` instead. Both verify the
downloaded bytes against the requested address before returning them (see
[#178](https://github.com/solardev-xyz/freedom-browser/issues/178)). For a
whole blob (the counterpart of `GET /bytes/<ref>`), use `swarm_readData`: the
node joins it and checks every chunk it fetches.

This document describes the code as it is. The sources of truth are:

| Layer         | File                                                                                                                                                       | Role                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Page shim     | `src/main/webview-preload.js` (the `window.swarm` block)                                                                                                   | Request ids, convenience wrappers, events; every request to main                |
| Page requests | `src/main/page/page-requests.js`, `src/main/page/page-swarm.js`                                                                                            | The attested requester, prompts (the chrome renders them), deadlines            |
| Main process  | `src/main/swarm/swarm-provider-ipc.js`                                                                                                                     | The authority: re-checks grants, validates params, limits, pre-flight, dispatch |
| Services      | `src/main/swarm/{publish,chunk,feed,messaging}-service.js`, `feed-store.js`, `swarm-permissions.js`, `subscription-registry.js`, `permission-manifests.js` | Node calls, identities, grants, subscriptions                                   |

The method list is `KNOWN_METHODS` in `swarm-provider-ipc.js`; behaviour is
pinned by `swarm-provider-ipc.test.js`.

## Availability

`window.swarm` is installed in the page's main world of every web page's top
frame before any of the page's own scripts run, the same way as
`window.ethereum` and `window.radicle`. Classic, `defer` and module scripts can
all read it while the page parses, and a page's Content Security Policy does
not affect it.

It is not injected into:

- **private windows** (no provider at all, same as `window.ethereum` and
  `window.radicle`);
- **Freedom's internal pages** (`freedom://…`), which talk to the main process
  through their own API;
- **iframes**: the provider exists only in the top frame, and the chrome drops
  provider messages that do not come from the tab's main frame.

When **Settings → Advanced → Enable Identity & Wallet** is off, the object is
still present but every call fails with `4900` ("Swarm provider is not
available"). Detect Freedom with `window.swarm?.isFreedomBrowser === true`.

## Provider object

```javascript
window.swarm.request({ method: string, params?: object }): Promise<any>
```

`params` defaults to `{}`. Every method but the [storage](#storage) ones also
has a convenience wrapper that calls `request` with the same name minus the
`swarm_` prefix, e.g. `window.swarm.publishData(params)`,
`window.swarm.readChunk(params)`, `window.swarm.listFeeds()`. Call the storage
methods through `request`.

Events (EIP-1193 style):

```javascript
window.swarm.on(event, handler)              // also addListener
window.swarm.removeListener(event, handler)
window.swarm.removeAllListeners(event?)
```

`event` is one of `connect`, `disconnect`, `message`; see [Events](#events).

### Timeouts

A request that has had no answer is rejected with
`{ code: -32603, message: 'Request timed out' }` after:

- **300 s** for `swarm_publish*`, `swarm_send*`, `swarm_createFeed`,
  `swarm_updateFeed`, `swarm_writeFeedEntry`, `swarm_writeSingleOwnerChunk`,
  `swarm_getSigningIdentity`, `swarm_getEncryptionKey`,
  `swarm_deriveSharedSecrets`, `swarm_getMessagingIdentity`,
  `swarm_subscribe`, `swarm_openAct` and the storage methods
  (`swarm_getStorageOwner`, `swarm_getStorageStatus`, `swarm_addBatch`,
  `swarm_signIn`) (these may wait on a consent prompt or a node write), and
  `swarm_readData` (a blob of several MiB fetched from the network);
- **60 s** for everything else, including `swarm_requestAccess`.

Freedom itself keeps the time, from when the request reaches it, until
the request's prompt shows: a prompt on screen waits for the user, with no
limit, and the page waits for the answer. A request whose prompt never
showed within its time (a background tab's, say) is closed and rejected as
above, and nothing happens for it. A large upload's wait for its turn
([Limits](#limits)) comes before the request reaches Freedom, so it doesn't
count.

An upload Freedom sends to the node (`swarm_publishData`,
`swarm_publishFiles`) stops when its request ends that way, or its page
navigates. It is also given up on, with `-32603`, when the node stops taking
it for 60 s, or hasn't answered 300 s after taking it all. A chunk or feed
write stops the same way, and is given up on after 300 s. The node-side
bounds named elsewhere (15 s to mine a GSOC topic, 30 s for a subscription
to establish) cover only that stage, not the request end to end.

A timed-out request may still complete on the node. A response that settles
after the page navigated away is never delivered to the new document.

### Binary data

Write methods take `data` as a string (encoded as UTF-8), `Uint8Array` or
`ArrayBuffer`. Read methods return the bytes as a base64 string with
`encoding: 'base64'`.

## Errors

Rejections are `Error` objects with `code`, `message` and, for most
validation and node failures, `data`:

| Code     | Meaning                                                              | What to do                                                                 |
| -------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `4001`   | The user rejected the prompt                                         | Stop; ask the user again only on a new user action                         |
| `4100`   | Origin not authorized (`data.reason` says which grant is missing)    | Call `swarm_requestAccess`, or the tier's method to trigger its prompt     |
| `4200`   | Unknown method                                                       | Feature-detect with `swarm_getCapabilities`                                |
| `4900`   | Node unavailable or provider disabled (`data.reason`)                | Retry later; the setup reasons send the user to Freedom's publish setup    |
| `-32002` | A hardware-wallet signature is in progress in the sidebar            | Retry once the device confirmation is done                                 |
| `-32602` | Invalid params (`data.reason`, sometimes `data.limit`/`data.actual`) | Fix the request; `rate_limited` and `too_many_subscriptions` are retryable |
| `-32603` | Internal error (node error message passed through, or a timeout)     | Usually transient; retry with backoff                                      |

### `data.reason` values

**`4100`**

| Reason                   | Raised when                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `not_connected`          | The origin has no connection grant                                                           |
| `feed_not_granted`       | A feeds/signing method without the feed grant                                                |
| `messaging_not_granted`  | A messaging method without the messaging grant                                               |
| `storage_not_granted`    | A storage method without the storage grant                                                   |
| `tag_ownership_mismatch` | `swarm_getUploadStatus` for a tag this origin did not create, or one already reported `done` |
| `shared_identity`        | `swarm_writeSingleOwnerChunk` while the origin's active identity is shared with other sites  |
| `freedom_identity`       | `swarm_publishSingleOwnerChunk` with an `owner` that is the Ant wallet or a wallet account   |
| `act_not_granted`        | `swarm_openAct` answered by no prompt and no "always allow" rule for this publisher          |
| `batch_not_approved`     | `swarm_addBatch` first add of a batch answered by the storage auto-approve, not the prompt   |

A `4100` raised by the chrome before the request reaches the main process
carries the message `Origin not authorized. Call swarm_requestAccess first.`
and no `data`.

**`4900`**

| Reason                                | Raised when                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node-stopped`                        | The node is off or failed, or does not answer (reads probe `/node` with a 5 s timeout)                                                                                      |
| `node-not-ready`                      | The node is still connecting to Gnosis Chain or to peers, is still looking for the wallet's existing storage, or a batch bought moments ago is not yet known to the network |
| `ultra-light-mode`                    | The node runs in ultra-light mode (no Gnosis Chain connection) and cannot publish                                                                                           |
| `no-usable-stamps`                    | No postage batch with room for the write                                                                                                                                    |
| `subscription_cancelled`, `cancelled` | A subscription was torn down (navigation, tab close, grant revoked) before it was established                                                                               |
| `establish_timeout`                   | A subscription did not establish within 30 s                                                                                                                                |
| `node_subscription_limit`             | The node's subscription pool is full (possibly because of other origins)                                                                                                    |

The four setup reasons (`node-stopped`, `node-not-ready`, `ultra-light-mode`,
`no-usable-stamps`) on a write method also open Freedom's publish setup screen
for the user. Reads report only `node-stopped` and `node-not-ready`. A `4900` without `data`
means the provider is disabled, or (message "Could not refresh this app’s
permission manifest", with a typographic apostrophe U+2019) the app's permission manifest could not be fetched.

A call made while Freedom starts, stops or restarts the node (at launch, when
the identity is set up or its keystore is recovered after an unlock, or from
the Restart button) waits for the node, for up to 30 s, instead of failing. A
node still starting after that is `node-not-ready`, so `node-stopped` means a
node that is off, failed or not answering. `swarm_getCapabilities` does not
wait: it reports `node-not-ready` until the node is back.

**`-32602`**

| Reason                                                                                                          | Methods                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `invalid_params`                                                                                                | Any (generic shape error)                                                                                                |
| `unsupported_option` (+ `data.option`)                                                                          | Methods that take `options`: it must be absent or `{}`; `swarm_subscribe` `history` on a node without the mailbox        |
| `payload_too_large` (+ `limit`, `actual`)                                                                       | Publish, chunk, feed-entry and message writes, `swarm_deriveSharedSecrets` (an empty feed entry has neither field)       |
| `data_too_large` (+ `limit`, `actual`)                                                                          | `swarm_readData`, `swarm_readFeedEntry` (`actual` only when the node declared the size)                                  |
| `missing_content_type`                                                                                          | `swarm_publishData`                                                                                                      |
| `empty_files`, `too_many_files`, `invalid_path`, `duplicate_path`, `invalid_index_document`                     | `swarm_publishFiles`                                                                                                     |
| `invalid_reference`, `invalid_span`, `invalid_identifier`, `invalid_owner`                                      | Chunk methods, `swarm_readData`, `swarm_updateFeed`, feed reads                                                          |
| `invalid_signature`                                                                                             | `swarm_publishSingleOwnerChunk`: malformed, or does not recover to `owner` for this identifier and chunk                 |
| `chunk_not_found`, `chunk_type_mismatch`                                                                        | Chunk reads, `swarm_readData`                                                                                            |
| `invalid_feed_name`, `invalid_topic`, `feed_not_found`, `feed_empty`, `entry_not_found`, `index_already_exists` | Feed methods                                                                                                             |
| `invalid_topic`, `invalid_recipient`, `invalid_target`, `invalid_payload`, `invalid_address`, `invalid_kind`    | Messaging methods                                                                                                        |
| `invalid_public_key` (+ `index` when one key of the list is at fault)                                           | `swarm_deriveSharedSecrets`                                                                                              |
| `too_many_subscriptions` (+ `limit`)                                                                            | `swarm_subscribe`                                                                                                        |
| `rate_limited`                                                                                                  | Permission-free reads (+ `windowMs`, `maxRequests`, `maxBytes`), new GSOC topics (+ `limit`, `windowMs`, `retryAfterMs`) |
| `invalid_publisher`, `invalid_history_address`, `invalid_timestamp`, `act_not_found`, `content_not_found`       | `swarm_openAct` (also `invalid_reference`, `invalid_path`, `data_too_large`, `rate_limited`)                             |

**`-32603`** carries a `data.reason` only for `gsoc_mining_timeout` and
`gsoc_mining_failed` (deriving a GSOC topic's signer failed or ran past 15 s),
and for `vault_locked` from `swarm_publishSingleOwnerChunk` (a wallet
account's address is not known until the vault is unlocked, so the owner
cannot be checked against it), and from `swarm_getStorageOwner`,
`swarm_addBatch` and `swarm_signIn` (the storage owner is the vault's node
wallet).
Bee 5xx responses and network errors are `-32603`, with two exceptions where
the node reports a missing entry as a 500: feed reads (and the next-index
lookup behind feed writes without an `index`) treat any Bee 500 like a 404, so a node-internal
500 surfaces as `-32602 feed_empty` / `entry_not_found`; chunk reads map a
500 whose body is exactly `read chunk failed` to `-32602 chunk_not_found`.
So a `-32602` "not found" on a feed read means "not found, or the node
failed while looking"; retrying once is cheap if the feed is expected to
exist.

## Permission tiers

Grants are keyed by the **origin of the tab's address bar**, derived by
Freedom, never by anything the page controls (`window.location` is not used).
The key is path-insensitive:

| Address bar                                   | Permission key            |
| --------------------------------------------- | ------------------------- |
| `bzz://<ref>/page`                            | `bzz://<ref>`             |
| `bzz://myapp.eth/page`, `ens://myapp.eth/#/x` | `myapp.eth`               |
| `ipfs://<cid>/docs`                           | `ipfs://<cid>`            |
| `https://app.example.com/x`                   | `https://app.example.com` |

A content-addressed `bzz://<ref>` origin changes with every redeploy. An app
that wants its grants and feeds to survive a redeploy should be served under
an ENS name.

| Tier           | Methods                                                                                                                              | Grant                        | Prompt                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Public**     | `swarm_getCapabilities`, `swarm_readChunk`, `swarm_readData`, `swarm_readSingleOwnerChunk`, `swarm_readFeedEntry`, `swarm_listFeeds` | none                         | never                                                                                                                              |
| **Connection** | `swarm_requestAccess`                                                                                                                | —                            | once per origin                                                                                                                    |
|                | `swarm_getUploadStatus`                                                                                                              | connection                   | never                                                                                                                              |
| **Publish**    | `swarm_publishData`, `swarm_publishFiles`, `swarm_publishChunk`, `swarm_publishSingleOwnerChunk`                                     | connection                   | every call, unless "always allow" (`autoApprove.publish`)                                                                          |
| **Feeds**      | `swarm_createFeed`, `swarm_updateFeed`, `swarm_writeFeedEntry`                                                                       | connection + feed grant      | the first call grants the tier and picks the identity; later calls prompt unless `autoApprove.feeds`                               |
| **Signing**    | `swarm_getSigningIdentity`, `swarm_writeSingleOwnerChunk`, `swarm_getEncryptionKey`, `swarm_deriveSharedSecrets`                     | connection + feed grant      | as Feeds, with `autoApprove.signing`                                                                                               |
| **Messaging**  | `swarm_getMessagingIdentity`, `swarm_subscribe`, `swarm_sendPss`, `swarm_sendGsoc`                                                   | connection + messaging grant | the first call grants the tier; sends prompt every time unless `autoApprove.messaging`; identity and subscribe do not prompt again |
|                | `swarm_unsubscribe`                                                                                                                  | connection                   | never                                                                                                                              |
| **ACT**        | `swarm_openAct`                                                                                                                      | connection                   | every call, unless "always allow" for **this publisher** (stored per site and publisher)                                           |
| **Storage**    | `swarm_getStorageOwner`, `swarm_getStorageStatus`                                                                                    | connection + storage grant   | the first storage call grants the tier; then never                                                                                 |
|                | `swarm_addBatch`, `swarm_signIn`                                                                                                     | connection + storage grant   | every call, unless `autoApprove.storage` (for an add, a re-add only); the first is asked right after the grant prompt              |

Notes:

- Feeds and Signing share **one** feed grant; they differ only in which
  auto-approve flag skips the per-call prompt. The encryption key methods are
  in the Signing tier: `autoApprove.signing` covers them too, and their
  prompt names the encryption key instead of the publisher identity.
- A feed or signing call while the identity vault is locked asks the user to
  unlock it first (the unlock prompt names the site); then the feed prompt
  shows, unless the site's rule answers. The feed prompt shows the site's
  publisher identities and their owners, and the one the user picks becomes
  the site's.
- An "always allow" rule is turned on only from its own prompt; a site's
  permission screen can only turn one off. So is the storage grant: only its
  prompt (or a [manifest](#permission-manifests)) grants it, and the site's
  "Storage access" toggle only turns it off.
- Every rejected prompt is `4001`. No node write happens before the user
  approves.
- The main process re-checks every grant; the chrome's prompts are UX, not the
  security boundary.
- ACT consent is per **(site, publisher)** pair, never per site: the node's
  ACT key is one identity for every site, so one "always allow" for a whole
  site would open everything ever shared with the user. Each allowed
  publisher is listed, with its own Remove, on the site's Swarm permissions
  screen (the connection banner's manage link); a rule is set only from the
  ACT prompt.
- The user can revoke everything for an origin from the connection banner or
  Settings. **Disconnecting revokes the connection, the feed grant, the
  messaging grant, the storage grant, all auto-approvals and every ACT
  publisher rule**, closes the origin's live subscriptions and emits
  `disconnect`. It keeps the origin's publisher identities and feed records
  (see [Identity model](#identity-model)), so a reconnected origin signs with
  the same key and sees its old feeds, and the batches it added (see
  [Storage](#storage)).

### Permission manifests

A `bzz://` site can declare the capabilities it needs up front in a
`swarm-manifest.json` at its root (at most 8 KiB, no unknown fields), the
name the Swarm provider SWIP uses:

```json
{
  "schema": "swarm-manifest/1",
  "name": "My App",
  "description": "Optional, up to 160 characters",
  "capabilities": {
    "swarm": {
      "publish": { "why": "Up to 140 characters, shown in the consent sheet" },
      "feeds": { "why": "…" },
      "signing": { "why": "…" },
      "messaging": { "why": "…" }
    }
  }
}
```

Freedom also reads the older name, `freedom-manifest.json` with
`"schema": "freedom-manifest/1"`. Each file needs its own schema value, and
the first valid one wins, `swarm-manifest.json` first. An invalid
`swarm-manifest.json` lets the old file answer (a site with an error document
serves that document for the missing new file), but a fetch that fails (a
network error or a 5xx) stops the lookup there. A site that moves from the old
file to the new one with the same capabilities is not asked again.

`name` is at most 32 characters; at least one capability is required. Freedom
fetches the manifest when the page calls `swarm_requestAccess`, and checks it
before the first non-public method call in each document. The result is
cached per document (the tab plus its committed navigation): later calls in
the same document reuse it, and a manifest redeployed while the page is open
is not re-read until the page reloads or navigates. What a failed fetch (a
network error or a 5xx) does depends on whether the origin already has a
manifest on record:

- **No manifest on record yet** (first contact): the failure is treated as
  "no manifest", and that result is cached for the document like any other.
  `swarm_requestAccess` falls back to the plain connect prompt (a `connect`
  event, no capability grants), and the manifest is not fetched again until
  the page reloads or navigates.
- **A manifest on record**: the call fails with `4900` and the failure is not
  cached in the document, so a later call asks again. Freedom backs off
  between fetches (2 s, then 10 s, 30 s and 60 s), though, and a call inside
  the backoff window fails with `4900` straight away without refetching.

A "Don't allow" on the consent sheet _is_ cached for the document: every later
non-public call, including `swarm_requestAccess`, rejects with `4001` straight
away and no sheet is shown, until the page reloads or navigates. (The one
exception: if the sheet was declined from a call other than
`swarm_requestAccess`, the first `swarm_requestAccess` after it re-checks the
manifest and can show the sheet once more.) The decline is not stored beyond the
document, so a "Connect" button that calls `swarm_requestAccess` again after a
`4001` should tell the user to reload rather than expect a fresh sheet.

When a fetched manifest names capabilities the user has not yet approved,
Freedom shows one consent sheet covering all of them. Approving a capability
grants everything it needs in one step:

| Capability  | Grants                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `publish`   | connection, `autoApprove.publish`                                                              |
| `feeds`     | connection, an app-scoped identity (if the origin has none), feed grant, `autoApprove.feeds`   |
| `signing`   | connection, an app-scoped identity (if the origin has none), feed grant, `autoApprove.signing` |
| `messaging` | connection, messaging grant, `autoApprove.messaging`                                           |
| `storage`   | connection, storage grant, `autoApprove.storage`                                               |

Rejecting the sheet is `4001`. A capability removed from a redeployed
manifest has the grants it created withdrawn, and a manifest that disappears
or becomes invalid withdraws all of them; a wording-only change to `why` does
not re-prompt. If the manifest of an origin that already has one on record
cannot be fetched (a transient failure, retried with backoff), non-public
calls fail with `4900`. Manifests
are read only for `bzz://` origins; other origins use the per-call prompts
above.

## Identity model

Feed and SOC writes are signed with the origin's **active publisher
identity**, which the user picks in the first feeds/signing prompt and can
change in Settings. Two kinds exist (`identityMode`):

| `identityMode` | Key                                                                                | Linkable across origins?                      |
| -------------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `app-scoped`   | A dedicated key derived from the vault's recovery phrase for this site (see below) | No                                            |
| `bee-wallet`   | The Swarm node's wallet key                                                        | Yes: every origin using it shares the address |

Both keys sign nothing but Swarm chunks. The user's Ethereum accounts are
not publisher identities: an account also answers a site's `personal_sign`,
and a `personal_sign` of 32 bytes is exactly a feed update's signature. The
`ethereum-wallet` mode that offered them is gone (freedom-core design 0002,
#89). A feed identity stored in that mode is shown as unavailable, and every
call that would sign with it fails with an error saying so; nothing falls
back to another key, which would be another owner and so another feed.

- Identities are stored per origin in `swarm-feeds.json` and **survive
  disconnect**. Revoking the connection does not forget the key.
- Each feed stays bound to the identity that created it, even if the origin's
  active identity changes later. `swarm_getSigningIdentity` and
  `swarm_writeSingleOwnerChunk` use the _active_ identity.
- Signing needs the identity vault to be unlocked.
- `swarm_writeSingleOwnerChunk` needs an identity **only this origin uses**:
  an `app-scoped` one whose key index no other origin holds. Under
  `bee-wallet` or a shared index it fails with `4100` `shared_identity`, and
  the signing prompt says so. A raw SOC's identifier is the page's to choose,
  so under an owner other sites also sign with, a page could write another
  site's feed entries (`keccak256(topic || index)`). Feeds and
  `swarm_getSigningIdentity` work under every available identity, since feed
  topics are namespaced by origin.
- `swarm_publishSingleOwnerChunk` uses no identity: the page signs the chunk
  with a key it holds, and Freedom only checks the signature and stamps it.
  For the same reason as above it refuses an `owner` that is the Ant wallet
  or any wallet account (device accounts included) with `4100`
  `freedom_identity`: a wallet's `personal_sign` of 32 bytes is exactly a SOC
  signature, so a page that got one could otherwise write raw SOCs as that
  shared owner. An `app-scoped` key signs nothing but Freedom's own writes,
  so under one a page can only publish a chunk already signed for the
  network.

**App-scoped keys.** A site's app-scoped identities are numbered `n = 0, 1,
2, …`, and each key is derived from the recovery phrase and the site, the
recipe the Swarm provider SWIP specifies: path `m/44'/73406'/{a}'/{b}'/{c}'/{n}'`,
where `a`, `b` and `c` are the first three big-endian 32-bit words of
`SHA-256("swarm-provider/publisher-key/v1\n" + permissionKey)`, each with its
top bit cleared. Restoring the recovery phrase (on another device, or after
reinstalling without the profile) gives a site the same keys again, so its
feeds can still be updated and others still see the same author. Each such
identity stores its site and number (`siteKey: { site, index }`), so the key
does not depend on how a later version normalizes the address. Identities
created before this recipe keep their counter-numbered keys
(`m/44'/73406'/{publisherKeyIndex}'/0/0`); those can't be restored from the
phrase alone. Like the site encryption key, these keys follow the permission
key, so a redeployed `bzz://<ref>` site gets new ones. They come from the
whole BIP-39 seed, passphrase included, the same seed the wallet uses: a
wallet with a passphrase has its own site keys, and restoring them needs the
phrase and the passphrase. With no passphrase they are exactly the SWIP's.
Such an identity needs this version or later: an older Freedom keeps it in
the file but can't sign with it or show its owner until you update again.

Messaging is different: PSS decrypts with the **node's** key, so
`swarm_getMessagingIdentity` always reports `identityMode: 'bee-wallet'`, and
the PSS public key is the same for every origin. GSOC writes are signed with a
key mined from the topic, not with any user identity.

### Site encryption key

Each site also has an **encryption key** of its own: a secp256k1 key used
only for key agreement (`swarm_getEncryptionKey`,
`swarm_deriveSharedSecrets`), never for signing.

- It is the same whatever publisher identity the site signs with, and **no
  other site has it**, also when sites share the `bee-wallet` identity. Key
  agreement on a shared identity would let any site with signing access read
  what was encrypted to another, so that key is never used for it.
- It is derived from the vault's recovery phrase at
  `m/44'/73407'/{a}'/{b}'/{c}'`, where `a`, `b` and `c` are the first three
  big-endian 32-bit words of
  `SHA-256("swarm-provider/encryption-key/v1\n" + permissionKey)`,
  each with its top bit cleared. Restoring the recovery phrase restores the
  key on any device, with nothing else to back up. The label is
  vendor-neutral so that the recipe can be standardised with the Swarm
  provider API, and other browsers derive the same key from the same phrase.
- It follows the **permission key**. A `bzz://<ref>` origin changes with every
  redeploy, and so does its key: serve an app that encrypts under an ENS name
  or a feed manifest, or it cannot read what was encrypted to it before.
- Disconnecting does not change it, and nothing can rotate it. Rotate group
  keys with envelope encryption on top of it.
- Using it needs the identity vault to be unlocked.

## Origin isolation guarantees

- **Upload tags** (`tagUid` from `swarm_publishFiles`) are recorded against
  the origin that created them for the rest of the session (not persisted).
  `swarm_getUploadStatus` refuses any other origin's tag with `4100
tag_ownership_mismatch`, so a page cannot watch another site's uploads. The
  record is dropped once a status reports `done: true`; asking again after
  that also returns `tag_ownership_mismatch`.
- **Feed topics** are `keccak256("<permission key>/<feed name>")`. Two origins
  using the same feed name get different topics, and `swarm_readFeedEntry`
  `{ name }` always resolves against the _caller's_ origin. To read another
  origin's feed, pass its `topic` and `owner`.
- **`swarm_listFeeds`** returns only the caller's own feeds.
- **Subscriptions** are bound to the subscribing page. They are closed when
  that page navigates to a new document (not on hash or `pushState` routing),
  when the tab closes, or when the origin's grant is revoked, and messages are
  never delivered to a document of a different origin. `swarm_unsubscribe`
  only finds the caller's own subscription ids.
- **Messaging identity** discloses only the first 2 bytes of the node's
  overlay address (`pssTarget`), never the full overlay, which would be a
  cross-origin correlation handle and reveal the node's exact network
  position.
- PSS and GSOC topics are **not** origin-scoped: a topic string names the same
  channel for every app and every Swarm node. Use unguessable topics, or
  encrypt, if that matters.

## Limits

Reported by `swarm_getCapabilities` under `limits`:

| Limit                        | Value           | Applies to                                                                           |
| ---------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `maxDataBytes`               | 10 MiB          | `swarm_publishData`, `swarm_writeFeedEntry`                                          |
| `maxFilesBytes`              | 50 MiB (total)  | `swarm_publishFiles`                                                                 |
| `maxFileCount`               | 100             | `swarm_publishFiles`                                                                 |
| `maxPathBytes`               | 100 UTF-8 bytes | each `swarm_publishFiles` path                                                       |
| `maxChunkPayloadBytes`       | 4096            | `swarm_publishChunk`, `swarm_writeSingleOwnerChunk`, `swarm_publishSingleOwnerChunk` |
| `maxMessageBytes`            | 4000            | `swarm_sendPss`, `swarm_sendGsoc`                                                    |
| `maxTargetDepth`             | 3 bytes         | `swarm_sendPss` `targets`                                                            |
| `maxSubscriptions`           | 32 per origin   | `swarm_subscribe`                                                                    |
| `maxSharedSecretKeys`        | 256 per call    | `swarm_deriveSharedSecrets` `publicKeys`                                             |
| `maxStorageBatchesPerOrigin` | 16              | `swarm_addBatch`                                                                     |

Not reported there:

- **Permission-free read budget**, per origin over a fixed 60 s window that
  starts at the first read and resets 60 s later (not a rolling window),
  shared by `swarm_readChunk`, `swarm_readData`, `swarm_readSingleOwnerChunk`,
  `swarm_readFeedEntry`, `swarm_listFeeds` and `swarm_openAct` (which needs
  the connection, so it always has the larger budget): 600 requests / 5 MiB
  when the origin is connected, 120 requests / 512 KiB when it is not. Exceeding it is
  `-32602 rate_limited`; a read that crosses the byte budget is refused after
  the fact, so its data is not returned. `swarm_readData` is one request
  whatever the blob's size. Its root chunk (up to 4104 bytes) is charged as
  soon as it is read, even if the read is then refused; a blob held in that
  root chunk costs nothing more. A larger blob is charged its size in all,
  reserved before the node joins it, so a blob that would cross the byte
  budget, counting reads started earlier in the same window (including ones
  still in flight), is refused up front and is never downloaded. The
  reservation stands if the join fails. A reservation belongs to the window it
  was made in: when the window resets, a join still running from the old one
  no longer counts, so a page can have more than one window's worth of joins
  in flight at once, but never starts more than one window's worth per
  window. A blob larger than
  the whole byte budget is `data_too_large` instead (see the method).
  `swarm_readFeedEntry` is one request too, and its bytes are paid for
  before they are held, in the same way: the entry's single-owner chunk is
  charged once read, and a larger entry's size, from the span of the chunk
  it wraps, is reserved before the node joins it. The latest entry is read
  the same way, at the index the node names; when the node can't name one,
  the update chunks read to find it are charged too. An entry that does not
  fit is refused there and the rest of it is never downloaded.
- **New GSOC topics**: 16 per origin per 60 s (only topics that have to be
  mined count; cached topics are free). Exceeding it is `-32602 rate_limited`
  with `retryAfterMs`.
- **Feed names**: 1–64 UTF-16 code units (JavaScript `string.length`, so
  a character outside the Basic Multilingual Plane, such as most emoji,
  counts as 2), no `/`, no characters below U+0020.
- **Messaging topics**: 1–256 UTF-8 bytes, no control characters.
- **Large uploads**: a `swarm_publishData`, `swarm_writeFeedEntry` or
  `swarm_publishFiles` request over 1 MiB waits for its turn before it is
  sent. Freedom runs two such uploads at a time across all pages, a page's
  own one at a time, in the order they asked; at most 16 wait, and one more
  is refused with `-32005` (`Limit exceeded`). Every request, however large,
  also counts against what Freedom holds in flight for the page, its window
  and the browser; a request past those is refused with `-32005` too, and can
  be retried once others have finished.

## Methods

Hex strings are case-insensitive and have no `0x` prefix unless noted
(owners accept an optional `0x`). A _reference_ is 64 hex characters.

### Connection and capabilities

#### `swarm_requestAccess` → `{ connected: true, origin, capabilities: ['publish'] }`

Prompts the user to connect the origin (once). Calling it again when already
connected returns the same shape without a prompt. Rejection: `4001`.

When the origin has no connection yet, what the user sees depends on whether
it serves a [permission manifest](#permission-manifests):

- **No manifest**: the connect prompt. Approving it connects the origin and
  fires the `connect` event.
- **Manifest**: the manifest sheet instead. _Allow all_ connects the origin
  and grants every listed capability, including its auto-approval.
  _Connect, but ask each time_ connects the origin only: no identity, feed
  or messaging grant, no auto-approvals, so each publish, feed write,
  signing or messaging action still prompts as if there were no manifest.
  _Don’t allow_ is `4001`. In both approving cases the call resolves with
  the usual shape and the page gets a `connect` event. Read
  `swarm_getCapabilities` rather than assuming the manifest's capabilities
  were granted.

#### `swarm_getCapabilities` → capability object (public)

```javascript
{
  specVersion: '1.0',
  canPublish: boolean,          // connected AND node ready to publish
  reason: null | 'not-connected' | 'node-stopped' | 'node-not-ready'
             | 'ultra-light-mode' | 'no-usable-stamps',
  publisherIdentityModes: ['app-scoped', 'bee-wallet'],
  storageOwnerModes: ['bee-wallet'],
  features: ['messaging', 'encryption-key', 'storage'],
  extensions: { publisherSigning: true, encryptionKey: true,
                pageSignedSingleOwnerChunks: true, actShares: true,
                pssHistory: boolean },  // the node has the PSS mailbox
  limits: { maxDataBytes, maxFilesBytes, maxFileCount, maxPathBytes,
            maxChunkPayloadBytes, maxMessageBytes, maxTargetDepth,
            maxSubscriptions, maxSharedSecretKeys, maxStorageBatchesPerOrigin }
}
```

`reason` is `not-connected` whenever the origin is not connected, regardless
of node state.

`features` names the extensions a page can rely on, as the Swarm provider
SWIP does: `messaging` (PSS and GSOC), `encryption-key` (the
[site encryption key](#site-encryption-key)) and `storage`
([site-funded storage](#storage)). Detect extensions there;
`extensions` holds flags specific to Freedom.

### Publishing

#### `swarm_publishData { data, contentType, name? }` → `{ reference, bzzUrl }` (publish tier)

Uploads one blob. `contentType` is required (`missing_content_type`). `name`
labels the entry in the user's publish history. `bzzUrl` is
`bzz://<reference>`.

#### `swarm_publishFiles { files, indexDocument? }` → `{ reference, bzzUrl, tagUid }` (publish tier)

Uploads a directory as a manifest. `files` is an array of
`{ path, bytes, contentType? }`, where `bytes` is a `Uint8Array` or
`ArrayBuffer`. Paths are relative (`dir/file.html`): no leading `/`, no `\`,
no empty, `.` or `..` segments, no control characters, unique. `indexDocument`
must be one of the paths. Errors: `empty_files`, `too_many_files`,
`invalid_path`, `duplicate_path` (+ `path`), `invalid_index_document`,
`payload_too_large`.

#### `swarm_getUploadStatus { tagUid }` → tag status (connection tier)

`tagUid` is a positive integer from `swarm_publishFiles`. Returns:

```javascript
{ tagUid, split, seen, stored, sent, synced,
  progress: 0..100,          // sent / split
  done: boolean }            // split > 0 && sent >= split
```

Progress is measured by chunks _sent_, not _synced_, because sync can lag
indefinitely on a light node. Only the origin that created the tag may query
it, and only until it reports `done` (see
[Origin isolation](#origin-isolation-guarantees)).

### Chunks

#### `swarm_publishChunk { data, span?, options? }` → `{ reference }` (publish tier)

Uploads one content-addressed chunk (CAC). `data` is 1–4096 bytes. `span`
defaults to the payload length; pass a non-negative integer (or `BigInt` up
to 2^64−1) to build an intermediate chunk of a larger file. `options` must be
absent or `{}`.

#### `swarm_readChunk { reference, options? }` → `{ data, encoding: 'base64', span }` (public)

Downloads a CAC and verifies that its bytes hash to `reference`. `span` is a
number, or a `BigInt` above `Number.MAX_SAFE_INTEGER`. Errors:
`invalid_reference`, `chunk_not_found`, `chunk_type_mismatch` (the bytes are
not a valid CAC for that address, e.g. it is a SOC), `rate_limited`. This is
the supported route for verified raw chunk reads.

#### `swarm_readData { reference, options? }` → `{ data, encoding: 'base64' }` (public)

Downloads a whole blob, as published by `swarm_publishData` or uploaded to
`/bytes`, by its root reference. The node joins it (`GET /bytes/<ref>`): it
checks every chunk it fetches against its address, recovers erasure-coded
content from parity and falls back to the root chunk's replicas, so the page
needs no tree or coding code of its own. `data` is the blob's bytes, not a
manifest's file: a `bzz://` site reference returns the manifest's own bytes.

Freedom first reads the root chunk, verifies it against `reference` and takes
the blob's size from its span (with the redundancy level cleared from the
span's top byte). A blob larger than the origin's byte budget
([Limits](#limits): 5 MiB connected, 512 KiB not) is refused with
`data_too_large` (`data.limit`, `data.actual` in bytes) before the rest is
downloaded; one that fits the budget but not what is left of the current
window, counting reads started earlier in that window (in flight or not), is
`rate_limited`, also before the download. A join still running when the
window resets is not carried into the next one. Only unencrypted 32-byte references are accepted for now; an
encrypted 64-byte one is `invalid_reference`. Errors: `invalid_reference`,
`chunk_not_found` (the root or a chunk under it), `chunk_type_mismatch` (the
root is not a CAC for that address), `data_too_large`, `rate_limited`. The
page shim allows it 300 s (see [Timeouts](#timeouts)).

#### `swarm_writeSingleOwnerChunk { identifier, data, span?, options? }` → `{ reference, owner, identifier }` (signing tier)

Signs a single-owner chunk with the origin's active publisher identity and
uploads it. `identifier` is 32 bytes of hex. `data` is 1–4096 bytes. `owner`
is the checksummed `0x` signer address; `reference` is the SOC address. The
active identity must be one no other origin uses (an `app-scoped` identity
of its own); otherwise `4100` with `data.reason: 'shared_identity'`.

#### `swarm_publishSingleOwnerChunk { owner, identifier, signature, data, span?, options? }` → `{ reference, owner, identifier }` (publish tier)

Publishes a single-owner chunk the page signed itself, stamped with the
node's batch. Freedom signs nothing, so no feed/signing grant is needed: the
call takes the connection grant and the publish prompt (or the site's "always
allow" publish rule), like `swarm_publishChunk`. This is how an app that keeps
its own key (one it also uses in other browsers and clients) continues a feed
it owns from a Freedom page.

- `owner`: 40 hex, optional `0x`. `identifier`: 32 bytes of hex, no `0x`.
  `signature`: 65 bytes of hex, optional `0x`, `r ‖ s ‖ v` with `v` 27 or 28.
  `data`: 1–4096 bytes. `span` as for `swarm_publishChunk`.
- The signature must recover to `owner` over the SOC digest: an EIP-191
  (`personal_sign`) signature of the 32 bytes keccak256(`identifier` ‖ the
  address of the content-addressed chunk built from `span` and `data`). That
  is what bee-js's `makeSingleOwnerChunk` and Bee's `POST /soc` use. If it
  does not, the call fails with `invalid_signature` before a batch is chosen
  or anything is uploaded.
- `reference` is the SOC address, keccak256(`identifier` ‖ `owner`); `owner`
  comes back checksummed with `0x`.
- `owner` must not be one of Freedom's own signing addresses (the Ant wallet,
  any wallet account): `4100` `freedom_identity`. See
  [Identity model](#identity-model).
- Errors: `invalid_owner`, `invalid_identifier`, `invalid_signature`,
  `invalid_span`, `payload_too_large`, `unsupported_option`, the publish
  setup `4900` reasons, and `-32603` `vault_locked`.

Feature-detect it with `extensions.pageSignedSingleOwnerChunks` from
`swarm_getCapabilities`.

#### `swarm_readSingleOwnerChunk { address } | { owner, identifier }, options?` → SOC (public)

Pass either the SOC `address`, or `owner` (40 hex, optional `0x`) plus
`identifier`, not both. Returns:

```javascript
{ data, encoding: 'base64', span, reference, owner, identifier, signature }
```

The signature is verified against `reference` before returning. Errors as
`swarm_readChunk`, plus `invalid_owner` and `invalid_identifier`.

### Feeds

A feed is a sequence of entries at indexes `0, 1, 2, …` under a topic, signed
by one owner. Freedom derives the topic from the origin and the feed name (see
[Origin isolation](#origin-isolation-guarantees)) and keeps the feed's
metadata in its feed store.

#### `swarm_createFeed { name }` → `{ feedId, owner, topic, manifestReference, bzzUrl, identityMode }` (feeds tier)

Creates a feed and its feed manifest, signed by the origin's active identity.
`feedId` is `name`. `bzzUrl` (`bzz://<manifestReference>`) always resolves to
the content the feed currently points at. **Idempotent**: if the origin already
has a feed with this name, its stored metadata is returned and nothing is
written.

#### `swarm_updateFeed { feedId, reference }` → `{ feedId, reference, bzzUrl, index }` (feeds tier)

Points the feed at a Swarm `reference` by writing the next entry: the Unix
time in seconds (8 bytes, big-endian), then the reference, the layout Bee
resolves for `bzz://` feed manifests. Signed with the identity that created
the feed. Errors: `invalid_reference`,
`feed_not_found`.

#### `swarm_writeFeedEntry { name, data, index? }` → `{ index }` (feeds tier)

Writes an arbitrary payload as a feed entry. Without `index`, it is written at
the next free index; with an explicit `index`, an existing entry is never
overwritten (`index_already_exists`). Only the node's 404 for that entry
means the index is free: any other answer (a 500, a timeout, a chunk that is
not the entry, whatever its error text) refuses the write with `-32603`, and
it can be retried. The feed must exist (`feed_not_found`:
call `swarm_createFeed` first). Payloads larger than one chunk are uploaded and
wrapped by the node; if the node refuses the upload, that is the node's error
(`-32603`). `data` is at most `maxDataBytes`, as for `swarm_publishData`: a
larger one is `payload_too_large` (+ `limit`, `actual`). An empty `data` is
`payload_too_large` too: an entry carries at least one byte. Writes to one
feed are serialized, so concurrent writes get distinct indexes.

#### `swarm_readFeedEntry { name | topic, owner?, index? }` → `{ data, encoding: 'base64', index, nextIndex }` (public)

Pass exactly one of:

- `name`: one of the caller's own feeds. `owner` is optional; without it, the
  owner recorded when this origin created the feed is used (`feed_not_found`
  if there is none).
- `topic` (64 hex) and `owner` (required): any feed on Swarm.

`data` is the bytes the entry holds, the same whether it is read as the
latest entry or at its `index`. An entry that points the feed at a
reference, as `swarm_updateFeed` and bee-js's `uploadReference` write them,
is 40 bytes: the Unix time in seconds (8 bytes, big-endian), then the
32-byte reference. Read the content it points to with `swarm_readData`.

Without `index`, returns the latest entry, and `nextIndex` is the index the
next write would use. A feed whose latest entry points at content that is no
longer on Swarm still returns that entry. With `index`, `nextIndex` is always `index + 1`, whether or not
that slot is taken; it is **not** the next free index (reading index 0 of a
ten-entry feed returns `nextIndex: 1`). `nextIndex` is `null` where it would
pass `Number.MAX_SAFE_INTEGER`. To append, use `swarm_writeFeedEntry`
without `index`, or read without `index` first. The read is charged to the
permission-free read budget before the entry is downloaded
([Limits](#limits)): an entry larger than the origin's byte budget is
`data_too_large`, and one that does not fit what is left of the window is
`rate_limited`. Errors: `feed_empty` (no entries),
`entry_not_found` (no entry at `index`), `invalid_topic`, `invalid_owner`,
`invalid_feed_name`, `data_too_large`, `rate_limited`.

#### `swarm_listFeeds` → `[{ name, topic, owner, manifestReference, bzzUrl, createdAt, lastUpdated, lastReference }]` (public)

The caller's own feeds, from Freedom's feed store; `[]` if none. Takes no
params. Works without a connection, including after the user disconnected the
origin (feed records are kept).

### Signing identity

#### `swarm_getSigningIdentity` → `{ owner, identityMode }` (signing tier)

The address (`owner`, checksummed with `0x`) that `swarm_writeSingleOwnerChunk`
and newly created feeds will be signed with, and its kind. Does not need the
node to be running. This is the way to obtain the signing grant before the
first write.

### Encryption key

Key agreement with the site's [encryption key](#site-encryption-key). Pages
encrypt and decrypt themselves (for example HKDF and AES-GCM with WebCrypto);
the private key never leaves Freedom.

#### `swarm_getEncryptionKey` → `{ publicKey, curve: 'secp256k1' }` (signing tier)

The site's compressed public key (66 hex). Publish it, for example in one of
the site's feeds, so others can encrypt to it. Does not need the node to be
running.

#### `swarm_deriveSharedSecrets { publicKeys, options? }` → `{ sharedSecrets }` (signing tier)

ECDH between the site's key and each of 1–256 public keys (compressed, 66
hex, or uncompressed, 130 hex starting `04`; `0x` optional). Returns, in the
same order, each shared point's x coordinate as 64 hex: the same value the
other side gets from its private key and the site's public key. One call is
one prompt, so wrap a group key for every member in one call.

Use it as key material, not as a key: derive keys from it with a KDF and a
context of your own. A key that is not a point on secp256k1 is
`invalid_public_key` with its `index`. The whole list is checked before the
prompt: a request that would be refused (no keys, more than 256, a malformed
or off-curve key) gets its `-32602` without one.

It also lets a page use Swarm's access control (ACT) with the site's key,
building and reading the grantee data itself with the chunk methods. Bee and
Ant derive ACT keys as `keccak256(x ‖ nonce)` (nonce `0x00` for the lookup
key, `0x01` for the access-key decryption key), where `x` is this value
**with its leading zero bytes removed**, as Go's `big.Int.Bytes()` encodes it
(about one key in 256 has one). Ant's `crates/ant-crypto/src/act.rs` documents
the full scheme.

For example, one AES key per member from one prompt (`hexToBytes` is a
helper of your own):

```javascript
const { sharedSecrets } = await window.swarm.deriveSharedSecrets({ publicKeys: memberKeys });
const memberAesKeys = await Promise.all(
  sharedSecrets.map(async (secret) => {
    const material = await crypto.subtle.importKey('raw', hexToBytes(secret), 'HKDF', false, [
      'deriveKey',
    ]);
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(32),
        info: new TextEncoder().encode('my-app/member-key/v1'),
      },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  })
);
```

### Access control (ACT)

Content can be shared with a Swarm node through ACT, Swarm's access control:
the publisher uploads it with an encrypted reference and adds the node's
public key to the share's grantee list (bee-js `actPublisher`,
`actHistoryAddress`, `actTimestamp`). Only the node can open it, with its own
key. Freedom never forwards `Swarm-Act-*` headers from `bzz://` pages (see
[#429](https://github.com/solardev-xyz/freedom-browser/issues/429)), so this
method is the only way a page can open such a share.

#### `swarm_openAct { reference, publisher, historyAddress, timestamp?, path?, options? }` → `{ data, encoding: 'base64', contentType }` (ACT tier)

The node finds its grantee entry under `publisher` in the history, unwraps
the access key with its own key, decrypts `reference` and returns the content
it points at. The node's key never leaves the node.

- `reference`: the ACT reference the publisher handed out, 64 hex (or 128
  for content uploaded encrypted), no `0x`.
- `publisher`: the publisher's secp256k1 public key, compressed (66 hex,
  `02`/`03`) or uncompressed (130 hex, `04`), optional `0x`, any case.
  Freedom normalises it to the compressed form, which the prompt shows and
  the "always allow" rule stores, so every spelling of one key is one
  publisher.
- `historyAddress`: the ACT history reference, 64 hex, no `0x`.
- `timestamp`: unix seconds; which version of the grantee list to use. The
  node uses "now" when it is absent.
- `path`: absent for a blob uploaded as data (bee-js `downloadData`, the
  node's `/bytes`). A string for a file in an uploaded manifest (bee-js
  `downloadFile`, the node's `/bzz`): `''` for the manifest's index, or a
  relative path such as `docs/a.pdf` (no leading `/`, no `\`, no empty, `.`
  or `..` segments, no lone UTF-16 surrogates, at most 1024 UTF-8 bytes).
- `contentType` is the node's `Content-Type` for the content, or `null`.

Each call asks the user, in a prompt that names the site and the publisher
(key and address), unless the user ticked "Always allow this site to open
what this publisher shares with you" before. That rule covers this publisher
only; a share from any other publisher asks again. The prompt shows the rule
as it stands: unticking it, on Open or on Reject, removes it. Rejecting is
`4001`. An origin without a connection grant gets `4100` `not_connected`
first. A tab the Agent is driving is always asked. Freedom's identity core
opens the share, and checks the site's rule for that publisher, and the
Agent's hold on the tab, again just before the node does.

The bytes are charged to the origin's read budget ([Limits](#limits), 5 MiB
per 60 s for a connected origin): the length the node declares is reserved
before the body is read (a body without one is held to the budget as it
streams), and content larger than 5 MiB is `data_too_large`. For a bigger
file, share a manifest and open it one path at a time.

Errors: `invalid_reference`, `invalid_publisher`, `invalid_history_address`,
`invalid_timestamp`, `invalid_path`, `unsupported_option`, `act_not_found`
(the node holds no grantee entry under that publisher, or no history entry
at that time: the share is not for this node), `content_not_found`,
`data_too_large`, `rate_limited`, `4100` `act_not_granted`, and `4900`
`node-stopped`. The node's other failures are `-32603` with its message.

Feature-detect it with `extensions.actShares` from `swarm_getCapabilities`.

To share with a Freedom user, a publisher needs the user's node public key.
On Freedom's bundled node (Ant) that is the same key as the `pssPublicKey`
`swarm_getMessagingIdentity` returns (as of Ant v0.5.78, whose `/addresses`
reports one key for both). An external Bee node keeps a separate PSS key.
The user can copy their node's key from the Nodes menu's Swarm section
("ACT Public Key", the node's `/addresses` `publicKey`) for either node. No
provider method returns it: a stable node key identifies the user across
sites ([#1188](https://github.com/solardev-xyz/freedom-browser/issues/1188)).

### Messaging

PSS sends an encrypted message to one node; GSOC is a broadcast room that
anyone who knows the topic can write to and subscribe to. Both need the
messaging grant (see [Permission tiers](#permission-tiers)) and are ephemeral:
they spend postage like any write.

#### `swarm_getMessagingIdentity` → `{ pssPublicKey, pssTarget, identityMode: 'bee-wallet' }` (messaging tier)

`pssPublicKey` is the node's compressed secp256k1 key (66 hex) that peers
encrypt to; `pssTarget` is the 2-byte (4 hex) overlay prefix they send
toward. Share both with a correspondent so they can `swarm_sendPss` to you.

#### `swarm_sendPss { topic, recipient, targets, data, options? }` → `{ sent: true }` (messaging tier, prompts per send)

- `topic`: the channel string (hashed on the wire).
- `recipient`: the peer's `pssPublicKey` (66 hex starting `02` or `03`, optional `0x`).
- `targets`: the peer's `pssTarget`, 2–3 whole bytes of hex.
- `data`: 0–4000 bytes (an empty message is allowed).

Errors: `invalid_topic`, `invalid_recipient`, `invalid_target`,
`payload_too_large`.

#### `swarm_sendGsoc { topic, data, options? }` → `{ sent: true, address }` (messaging tier, prompts per send)

Broadcasts `data` (1–4000 bytes; empty is `invalid_payload`) to the topic's
room. `address` is the room's GSOC address, the same one `swarm_subscribe`
reports as `key`. Sending to a raw `address` is refused (`invalid_address`):
the signing key is mined from the topic, so the topic is required. The first
use of a topic mines its key (typically well under a second, up to 15 s);
see the new-topic limit under [Limits](#limits).

#### `swarm_subscribe { kind, topic | address, history?, options? }` → `{ subscriptionId, kind, key }` (messaging tier)

Opens a long-lived subscription; messages arrive as `message` events.

- `kind: 'gsoc'` with either `topic` or a 64-hex `address` (not both).
- `kind: 'pss'` with `topic` (`address` is refused); receives PSS messages
  addressed to this node.
- `history: true` (PSS only): the mailbox. When the subscription opens, the
  node sweeps its neighborhood for PSS messages sent to it on the topic
  earlier and delivers them along with live ones, so a page can catch up on
  what arrived while it wasn't listening.
  - It is a recent window, not the full backlog: it reaches back as far as
    the node's sweep goes (minutes to hours on a busy neighborhood), and
    messages whose postage expired are gone.
  - Recovered messages look like live ones; `receivedAt` is when Freedom got
    them. The sweep can overlap live delivery, and a reconnect after a
    dropped node connection sweeps again (recovering what the outage
    missed), so messages can arrive twice: give them ids of your own.
  - The backlog can arrive before `swarm_subscribe` resolves. Attach your
    `message` listener first, and match `subscription` once you have the id.
  - Because PSS uses the node's key, the backlog also holds messages other
    sites received on the same topic.
  - Only Freedom's own node has the mailbox. With a reused or external node
    (which may be Bee or an older Ant), `history: true` is refused with
    `unsupported_option` (`data.option: 'history'`) before any prompt.
    While Freedom's node is still starting it can't yet tell whether it will
    run its own node or reuse one already on the port, so the request is
    checked again once the node settles and refused then if it reused one.
    `swarm_getCapabilities` reports which in `extensions.pssHistory` (`true`
    while the node is starting, since it may yet be Freedom's own).
  - `history` must be a boolean. GSOC ignores it, since a GSOC address has
    no backlog.

`key` is the GSOC address or the PSS topic hash. Several subscriptions to the
same `kind`/`key`, from any origins, share one node connection, except that a
history subscription gets one of its own (the node sweeps the backlog once per
connection). Resolves
once the node accepts the subscription (bounded at 30 s). Errors:
`invalid_kind`, `invalid_topic`, `invalid_address`, `too_many_subscriptions`
(`-32602`, 32 per origin); `establish_timeout`, `node_subscription_limit`,
`subscription_cancelled` (`4900`, retryable). See
[Origin isolation](#origin-isolation-guarantees) for when subscriptions end on
their own. Delivery is best effort: a subscription whose messages arrive faster
than Freedom can hand them to the page (more than 64 messages, or 256 KiB,
waiting) is closed, and the page stops getting its messages; subscribe again to
resume. A history subscription's backlog that came while it opened (at most
256 messages) isn't counted there: it waits apart, ahead of the live messages,
and is delivered whole.

#### `swarm_unsubscribe { subscriptionId }` → `{ unsubscribed: true }` (never prompts; needs no connection)

Closes one of the calling page's own subscriptions. It is idempotent: an id
that is already closed, never existed or belongs to another page or origin
also resolves `{ unsubscribed: true }`, so a page can always unsubscribe while
tearing down, and the answer tells it nothing about other pages' ids. A
missing or empty id is `invalid_params`.

### Storage

The storage extension (the window.swarm SWIP's storage draft, #1404) lets a
site fund storage for the user's own node, for example a storage provider
paid by card. The node owns every batch and signs every stamp. With a relay
the node uploads through the provider's relay instead of pushing itself, so
it needs no xBZZ, xDAI or chequebook. Needs the storage grant (see
[Permission tiers](#permission-tiers)) and an Ant with
`POST /v0/storage/connect` and relay upload mode (freedom-hq/ant#353,
#354).

Freedom's identity core answers these methods: it holds the storage grant,
the batches each site added, the chain reads and the node wallet's key.
Freedom's main process prompts, and hands the core every add and sign-in
with how the user approved it (the prompt, or the site's rule); the core
refuses one without. A site's adds go one at a time, in order, with the
descriptions Freedom makes for their prompts, so a page that adds in a loop
waits its turn. The node reads have the request's deadline, not 5 s each.

#### `swarm_getStorageOwner` → `{ owner, identityMode: 'bee-wallet' }` (storage tier)

The address the site should buy batches for (`createBatch(owner, …)`): the
node wallet, shared with every site that asks. App-scoped owners need a node
that stamps with more than one key (freedom-hq/ant#349); until then
`storageOwnerModes` is `['bee-wallet']`.

Freedom answers only while Ant stamps with that key: it compares Ant's
`/addresses` with the identity's node wallet. A node that started before the
identity was set up, or one whose re-keying failed, has a key of its own, and
a batch bought for the identity's address would be one it can't use. Then
the answer is `4900 node-not-ready`, as it is for `swarm_addBatch` and
`swarm_signIn`; `node-stopped` when Ant isn't running, and `-32603
vault_locked` while the identity vault is locked.

#### `swarm_addBatch { batchId, relay? }` → `{ added: true, batch }` (storage tier, prompts per call)

Freedom reads the batch from Gnosis itself, through its own chain reads (a
quorum of RPCs or a proof verifies a reading; a single RPC doesn't):

- its owner must be the storage owner;
- it must have balance left;
- the node must not hold it already, unless this origin added it: Ant
  re-binds a registered batch to the relay it is given, so the user's own
  batches and other sites' are refused (`batch_in_use`, the same answer for
  both). Re-adding a batch this origin added (a new relay, a retry after the
  node didn't answer) is allowed. While Ant is still finding the batches its
  wallet owns (after a start), the node's list can be incomplete, so the
  call is `4900 node-not-ready` until it has. A batch the node already lists
  before any site adds it (found by that scan after a restart) can't be
  added by a site.

These checks run only once the origin holds the storage grant; a first call
asks for the grant before Freedom reads anything. A request they refuse gets
its error and no prompt. `autoApprove.storage` doesn't answer a batch's first
add, only a re-add of a batch this origin added (a new relay, a retry), and
never for a tab the Agent holds: batch owners are public, so a site could
otherwise watch for batches bought for the node wallet and add one another
site's provider paid for before that site does. An automatic first add is
refused with `4100` (`batch_not_approved`). The per-call prompt shows that
reading (size, paid until, the relay's host, and whether the reading was
verified or came from a single RPC), never the page's parameters. Freedom
reads the batch again just before the node adopts it, with the grant, the
rule and the Agent's hold on the tab: a grant revoked meanwhile is `4100
storage_not_granted`, and for an add the rule answered, a rule turned off
is `4100 not_auto_approved` and a tab the Agent took `4100 agent_custody`
(a sign-in the same). Ant then adopts the batch, bound to
`relay` when given. `relay` must be `wss://…/chunks/stream`, or `ws://` on a
loopback host. The origin's batches are kept with its storage grant, across a
storage revoke and a disconnect too: they stay bound to its relay, so no
other site may add them, and they're listed again (and still count toward
the limit) once the origin is connected and granted storage again. `batch`
is a `StorageBatch`, as in the status.

The origin claims the batch before the node is asked, so two origins adding
it at once can't both pass. A refusal from the node drops a first add's
claim. A node that doesn't answer may have adopted the batch all the same,
so the claim stays and only this origin can add the batch again; the answer
is `4900 node-not-ready` ("The node did not answer"). That includes a node
that refused the connection outright, which Freedom can't tell from one
that took the request and went quiet.

Errors (`-32602`): `invalid_batch_id`, `batch_not_found`,
`not_batch_owner`, `batch_expired`, `batch_in_use`, `invalid_relay`,
`unsupported_option`, `limit_exceeded` (16 per origin). `4900
node-not-ready` when the chain or the node's batches can't be read, or the
node can't adopt batches (an older Ant). A reply from Gnosis that can't be
decoded says `Could not read the batch from Gnosis: the reply could not be
decoded`. A batch record the origin's grant can't hold (a damaged file's) is
`storage_not_granted`, and the node isn't asked.

#### `swarm_getStorageStatus` → `{ batches: StorageBatch[] }` (storage tier)

The batches this origin added, as the node reports them now:
`{ batchId, owner, depth, capacityBytes, usedBytes, fullness, expiresAt, relay,
usable, reason }`. `usedBytes` is the chunks the node stamped with the batch
× 4096, each chunk once (Ant's `stampedChunks`); with a node that doesn't
count them, it is read from the fullest bucket instead, as before. `fullness`
(0 to 1) is how full the batch's fullest collision bucket is. An immutable
batch takes no new chunks at 1, which can come before `usedBytes` reaches
`capacityBytes` or after it. A mutable batch keeps taking chunks at 1: a full
bucket starts over and overwrites its oldest stamps, so the chunks they
covered can drop from the network, and `usedBytes` then reads lower than what
was uploaded, since the count starts over with the bucket. `reason` is
`expired`, `full`, `propagating`, `not-usable` or `not-on-node` when `usable`
is false. `propagating` is a batch bought or connected moments ago, as the
node reports it (Ant's `propagating` flag): the network learns of it within
about 70 seconds, and uploads already work. A node without that flag reports
such a batch as `not-usable`. `expired` is a batch the node reports out of
balance or gone from the chain; its `expiresAt` is `null`. Otherwise
`expiresAt` is an estimate at today's storage price. `owner` is `null` while
the identity vault is locked.

The status never says who pays for a batch. Freedom's own Storage screen
does (`fundedBy`: the site that added it, or `null`), for a single batch as
for the whole list.

While Freedom is pricing or paying to resize one of its batches, the node's
list is read for the status once those reads have answered (each has its own
time limit), so the answer can take longer then, usually a few seconds.

#### `swarm_signIn { nonce, expirationTime? }` → `{ message, signature, address }` (storage tier, prompts per call)

An ERC-4361 sign-in that Freedom builds for the requesting origin. Its fixed
fields:

- statement: "Sign in with the key that owns your Swarm storage.";
- chain ID 100;
- resource `urn:swarm-provider:storage-owner`.

It is signed (EIP-191) with the storage-owner key, and the page chooses only
the nonce (8 or more letters and digits) and an optional expiry, an RFC 3339
time in the future. An expiry that isn't a real time (`2027-13-45T99:99:99Z`)
is `-32602 invalid_params`, before anything is signed. Only web origins sign
in (`https`, or `http` on loopback; otherwise `unsupported_origin`): the
server checks the message's domain and URI against its own. The output
matches the SWIP's test vector. The identity vault signs only this message,
only for the requesting origin and only with the node wallet, and only while
the origin still holds the storage grant (and, for a sign-in its rule
answered, the rule, outside the Agent's hold on the tab). A sign-in resets
the vault's auto-lock timer, as a signature does.

**`canPublish`.** `swarm_getCapabilities` reports the same readiness check
every write runs. A batch a site added is not counted on its own: it makes
`canPublish` true only once the node's readiness does, as with any other
batch.

## Events

| Event        | Payload      | When                                                                                         |
| ------------ | ------------ | -------------------------------------------------------------------------------------------- |
| `connect`    | `{ origin }` | The origin was connected, by the connect prompt or the manifest sheet; every open page of it |
| `disconnect` | `{ origin }` | The origin's connection was revoked; every open page of the origin                           |
| `message`    | see below    | A subscribed message arrived; only the page that subscribed                                  |

```javascript
{
  type: 'swarm_subscription',
  subscription: subscriptionId,
  result: { kind: 'gsoc' | 'pss', key, data /* base64 */, encoding: 'base64',
            receivedAt /* ms since epoch */ }
}
```

Freedom sends each event only to the page it is for, never through the
browser's own UI: a page that has navigated away hears nothing more, and its
subscriptions end with it. `connect` is not emitted when the origin was already
connected. `disconnect` is not emitted when only one tier is revoked (e.g.
messaging in Settings). For a DNS name served over IPNS, no event is sent once
the name no longer points at the page's content. Do not treat the events as
the only source of truth: a call failing with `4100` means the grant is gone.

## Example

```javascript
if (!window.swarm?.isFreedomBrowser) throw new Error('Open this app in Freedom');

const caps = await window.swarm.getCapabilities();
await window.swarm.requestAccess(); // prompt once

const { bzzUrl } = await window.swarm.publishData({
  data: '<h1>Hello</h1>',
  contentType: 'text/html',
});

await window.swarm.createFeed({ name: 'notes' }); // grants the feed tier
const { index } = await window.swarm.writeFeedEntry({ name: 'notes', data: 'first' });
const entry = await window.swarm.readFeedEntry({ name: 'notes' });
console.log(atob(entry.data)); // "first"

window.swarm.on('message', ({ subscription, result }) => {
  /* … */
});
await window.swarm.subscribe({ kind: 'gsoc', topic: 'my-app/lobby' });
await window.swarm.sendGsoc({ topic: 'my-app/lobby', data: 'hi' });
```

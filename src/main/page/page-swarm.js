'use strict';

/**
 * The Swarm dispatcher for page requests (freedom-core design 0011, "The
 * dispatcher"; step PRQ-7).
 *
 * The chrome's `swarm-provider.js` keyed a page's Swarm request on its own
 * record of the tab's URL and named the site to main
 * (`swarm:provider-execute`, `origin`). Main now serves the request itself,
 * from the attested requester (`page-documents.js`): the backend call takes
 * the requester's key, never a string a renderer sends.
 *
 * PRQ-7a: the methods that need neither a prompt nor the permission
 * manifest's check, the chrome's public methods:
 *
 *   - `swarm_readChunk`, `swarm_readData`, `swarm_readSingleOwnerChunk`:
 *     permission-free. The key picks only a rate, the read budget's bucket
 *     and whether it is a connected site's, so it runs on the document's key
 *     as it stands, with no resolution. A document with no key reads on the
 *     anonymous budget, in one bucket shared by every keyless document.
 *   - `swarm_getCapabilities` (whether the site is connected),
 *     `swarm_readFeedEntry` and `swarm_listFeeds` (the site's feed records:
 *     a feed read by `name` takes its topic and owner from them):
 *     name-revalidated. For a DNS name over IPNS the name is resolved again
 *     before the key is first used, the document must still hold it in the
 *     same run as the use, and after the method's wait the name is resolved
 *     again before the answer goes out. A document with no key, and one
 *     whose name has moved off its IPNS key, is refused with nothing read
 *     ("This page has no address to connect from yet").
 *
 * PRQ-7b: connecting, the manifest check and messaging, with their prompts
 * (held per window by `page-prompts.js`, which the chrome renders):
 *
 *   - The permission manifest is checked by main, for the document's own
 *     URL and key, before each of these methods but `swarm_unsubscribe`,
 *     once per document (eagerly for `swarm_requestAccess`), as the chrome
 *     did per navigation. A consent shows as main's prompt
 *     (`swarm.manifest`); its token never leaves main, and main decides it
 *     under the key's lock, once the name answers again inside it, and
 *     holds the lock until it has read back the grant an allowed decision
 *     made (permission-manifests.js `decidePageManifest`). The sheet itself
 *     waits outside the lock.
 *   - `swarm_requestAccess`: a connected site is marked used; otherwise
 *     main prompts (`swarm.connect`) and, on the user's approval, writes the
 *     grant itself, for the requester's key. A site connected by this
 *     request hears `connect`, every live document of its key; a site whose
 *     grant is revoked hears `disconnect`, every live document of its key
 *     (`registerSwarmPageEvents`).
 *   - `swarm_getMessagingIdentity`, `swarm_subscribe`, `swarm_sendPss`,
 *     `swarm_sendGsoc`: a connected site without the messaging grant is
 *     asked for it (`swarm.messaging`, grant mode), and main writes it. A
 *     send otherwise asks per message (`swarm.messaging`), unless the site's
 *     messaging rule answers, which it never does for a tab in Agent
 *     custody, read live: when the rule is chosen, and again just before the
 *     send, after its last wait. "Always allow" on a send sets the rule, by
 *     main.
 *   - A subscription is bound to its document: its messages go to that
 *     document alone, through `sendEvent` (with the document's nonce, and
 *     for a name-keyed document after the name answers again), and it ends
 *     with the document. One whose name moves off its IPNS key ends at its
 *     next message. `swarm_unsubscribe` is exempt: it ends one of the
 *     document's own subscriptions, with no resolution.
 *
 * Every grant write main makes on a decision runs under the key's lock,
 * after the name answers again, in the same run as its check that the
 * document still holds its key; so does the manifest decide main sends the
 * core, which makes the decision's grant writes. Every effect (a send, a
 * subscription opened) is checked the same way just before it, after the
 * method's last wait (`meta.page.effect`).
 *
 * Every method answers `4900` while the Identity & Wallet switch is off, as
 * the chrome did.
 *
 * PRQ-7c: publishing, with its prompt (`swarm.publish`):
 *
 *   - `swarm_publishData`, `swarm_publishFiles`, `swarm_publishChunk`,
 *     `swarm_publishSingleOwnerChunk` (a chunk the page signed itself): the
 *     manifest checked first, as for messaging; a site that isn't
 *     connected is refused; otherwise main prompts (`swarm.publish`, with
 *     main's view of what the page would publish), unless the site's
 *     publish rule answers, which it never does for a tab in Agent custody,
 *     read live: when the rule is chosen, and again just before the upload,
 *     after its last wait. "Always allow", the prompt's one choice, sets
 *     the rule, by main. The upload is the effect: the name, custody, the
 *     rule, the connection and the document are checked just before it, in
 *     the same run (`meta.page.effect`). An upload that went out after a
 *     passing check answers with its reference, even if the name moves
 *     afterwards, as a send answers as sent; what it leaves held under the
 *     key, the tag's owner, is recorded only while the name still answers
 *     (`meta.page.afterEffect`). The two large uploads arrive on their
 *     tickets (`page:reserve`), and each copy main makes of their bytes is
 *     reported against the request's charge (`meta.page.copied`).
 *   - `swarm_getUploadStatus`: the tag's owner is held under the key, so
 *     the name is resolved before the read and again before the answer.
 *   - A write the node refuses because publishing isn't set up (`4900`
 *     with a setup reason) takes the user to the setup screen, as the
 *     chrome did: main tells the requesting window's chrome.
 *
 * PRQ-7d: feeds and signing, with their prompts (`vault.unlock`,
 * `swarm.feed`), and the last of window.swarm:
 *
 *   - `swarm_createFeed`, `swarm_updateFeed`, `swarm_writeFeedEntry` (the
 *     site's feeds rule) and `swarm_writeSingleOwnerChunk`,
 *     `swarm_getSigningIdentity`, `swarm_getEncryptionKey`,
 *     `swarm_deriveSharedSecrets` (its signing rule): the manifest checked
 *     first; a site that isn't connected is refused, and a shared-secrets
 *     request main would refuse is refused then, before any prompt
 *     (`shared-secrets-request.js`, main's own check). The identity core
 *     signs with the vault's keys and the prompt shows their owners, so a
 *     locked vault is unlocked first, on main's own prompt (`vault.unlock`).
 *     Then main prompts (`swarm.feed`), unless the site has feed access and
 *     its rule answers, which it never does for a tab in Agent custody, read
 *     live. The prompt's view carries the site's publisher identities and
 *     their owners, and a new app-scoped one; the user's pick comes back in
 *     its choices, and on approval main creates or activates that identity
 *     and grants feed access itself, with "always allow" the rule, under
 *     the key's lock once the name answers again.
 *   - A feed entry has `publishData`'s size class (freedom-core design
 *     0015's amendment to 0011, F-4): up to 10 MiB of data plus 64 KiB,
 *     over 1 MiB on its ticket (`page:reserve`), and each copy main makes of
 *     its bytes is reported against the request's charge.
 *   - Each write is its effect, guarded after the method's last wait (the
 *     identity core's signature among them) and run in the same run as its
 *     checks, by the services themselves (`guard(send)`): the guard owns the
 *     write. What a write leaves under the key (a feed's record, its last
 *     reference) is recorded only while the name answers. The signing
 *     identity, which discloses the site's owner, and the encryption key's
 *     two, which answer with the site's own key, answer keyless once the
 *     name has moved.
 *   - A new app-scoped identity is the site's own next key
 *     (`app-scoped:site:<n>`, #1155): the prompt shows the one the core
 *     previews, and the user's pick of it creates exactly that number.
 *
 * freedom-browser #1187: `swarm_openAct` (served by the core from cored
 * 0.45.0: freedom-core #668, #669), content a publisher shared with the
 * node through ACT, with its prompt (`swarm.act`):
 *
 *   - the manifest checked first; a site that isn't connected is refused;
 *     main's own check of the whole request (`describeActRequest`) refuses
 *     what main would refuse before any prompt, and the prompt shows only
 *     main's canonical values, never the page's text;
 *   - the site's grant for that publisher answers, which it never does for
 *     a tab in Agent custody, read live; otherwise main prompts, one prompt
 *     at a time per key, so an "always allow" answers the requests queued
 *     behind it. "Always allow" writes the grant for that publisher only
 *     (`approval.grant { op: "act" }` under `page`), by main; unticking it
 *     on the prompt removes one the site held;
 *   - the open goes to the core with how main approved it (`user` or
 *     `auto`); for `auto` the core reads the grant and custody again;
 *   - the content goes out only while the name still answers.
 *
 * The storage extension (#1416, served by the core from cored 0.45.0:
 * freedom-core #680, #681, #683, #684), a site's storage grant, for
 * `swarm_getStorageOwner`, `swarm_getStorageStatus`, `swarm_addBatch` and
 * `swarm_signIn`:
 *
 *   - the manifest checked first; a site that isn't connected is refused;
 *   - a site without the storage grant is asked for it (`swarm.storage`,
 *     grant mode), and main writes it (`approval.grant { op: "storage" }`
 *     under `page`, the only caller the core takes it from), under the
 *     key's lock once the name answers again, as for messaging;
 *   - `swarm_addBatch` is described first by the core (`swarm.describe`:
 *     the batch as it read it on Gnosis and its claim check), and an add it
 *     refuses gets its error and no prompt; then main prompts
 *     (`swarm.storage`, add mode, showing that description), unless the
 *     site's storage rule answers a re-add of a batch it added before;
 *   - `swarm_signIn` is prompted for (`swarm.storage`, sign-in mode), unless
 *     the site's storage rule answers it; the core builds the message for
 *     the page's own origin and the vault signs it with the Bee wallet, and
 *     a signed answer resets the vault's auto-lock timer
 *     (page-swarm-core.js);
 *   - the rule answers only under a grant held before the request, and
 *     never for a tab in Agent custody, read live; "Always allow" sets it
 *     (`approval.grant { op: "flag", flag: "storage" }`), by main;
 *   - an add and a sign-in go to the core with how main approved them
 *     (`user` for the prompt, `auto` for the rule), never without: the core
 *     re-reads the grant, the rule and custody before the claim and the
 *     signature;
 *   - what the answer reveals (the node wallet's address, the site's
 *     batches, a signature) goes out only while the name still answers.
 *
 * With PRQ-7d every window.swarm method is main's: the chrome's route
 * (`swarm:provider-execute`) and its manifest check and decide are gone,
 * and none of its channels writes a Swarm grant.
 *
 * **The backend** (freedom-core design 0015, SWM-7): the dispatcher's
 * checks, prompts and grant writes are main's; its backend call
 * (`execute`) and a document's subscriptions are page-swarm-core.js's
 * (`swarmCoreDependencies()`): each method goes to freedom-cored as
 * `swarm.request`, and the feed prompt's ops and the manifest check go to
 * the core's stores (the hello always names `swarm_stores`). The core is
 * the only Swarm backend.
 */

/** PRQ-7a: the methods that need no prompt and no manifest check. */
const SWARM_READ_METHODS = Object.freeze([
  'swarm_getCapabilities',
  'swarm_readChunk',
  'swarm_readData',
  'swarm_readSingleOwnerChunk',
  'swarm_readFeedEntry',
  'swarm_listFeeds',
]);

/** PRQ-7b: connecting. */
const SWARM_CONNECT_METHODS = Object.freeze(['swarm_requestAccess']);

/** freedom-browser #1187: ACT shares, consented per publisher. */
const SWARM_ACT_METHODS = Object.freeze(['swarm_openAct']);
// A read its grant answered whose grant went before the node opened the
// share: main's answer for no grant (handleOpenAct).
const ACT_NOT_GRANTED = Object.freeze({
  code: 4100,
  message: 'The origin is not authorized for this operation',
  data: Object.freeze({ reason: 'act_not_granted' }),
});

/** PRQ-7b: messaging. */
const SWARM_MESSAGING_METHODS = Object.freeze([
  'swarm_getMessagingIdentity',
  'swarm_subscribe',
  'swarm_unsubscribe',
  'swarm_sendPss',
  'swarm_sendGsoc',
]);

/** PRQ-7c: publishing. */
const SWARM_PUBLISH_METHODS = Object.freeze([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_getUploadStatus',
]);

/** PRQ-7d: feeds and signing, by the rule each one's prompt offers. */
const SWARM_FEED_METHODS = Object.freeze([
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
]);
// The site's own encryption key shares the signing grant and its rule.
const FEED_RULES = Object.freeze({
  swarm_createFeed: 'feeds',
  swarm_updateFeed: 'feeds',
  swarm_writeFeedEntry: 'feeds',
  swarm_writeSingleOwnerChunk: 'signing',
  swarm_getSigningIdentity: 'signing',
  swarm_getEncryptionKey: 'signing',
  swarm_deriveSharedSecrets: 'signing',
});
// Whether a rule covers the site's signer now, as the core reads it at each
// grant read (freedom-cored 0.49.0, freedom-core #753): `true` only for a
// rule bound to the owner of the site's active key; omitted while the core
// can't tell (the vault locked, the feed store unread).
const SIGNER_MATCHES = Object.freeze({ feeds: 'feedsSignerMatches', signing: 'signingSignerMatches' });
// The writes that sign with their feed's own identity, whatever identity is
// active (fc-swarm-provider's `feed_identity`): a feed's update and its
// entry. Each needs its feed to exist.
const FIXED_PUBLISHER = new Set(['swarm_updateFeed', 'swarm_writeFeedEntry']);
// The writes the core holds to the owner the user approved (`approved_owner`,
// freedom-core #756); a feed's create only for a new feed, as the core reads it.
const APPROVED_OWNER_METHODS = new Set([...FIXED_PUBLISHER, 'swarm_writeSingleOwnerChunk', 'swarm_createFeed']);
// What discloses the site's own keys' answers: keyless once the name moves.
const DISCLOSING = new Set([
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
]);

/** #1416: the storage extension, under the site's storage grant. */
const SWARM_STORAGE_METHODS = Object.freeze([
  'swarm_getStorageOwner',
  'swarm_addBatch',
  'swarm_getStorageStatus',
  'swarm_signIn',
]);
// The two a prompt or the site's storage rule approves each time.
const STORAGE_PER_CALL = new Set(['swarm_addBatch', 'swarm_signIn']);

/** Every method main's Swarm dispatcher serves: all of window.swarm's. */
const SWARM_PAGE_METHODS = Object.freeze([
  ...SWARM_READ_METHODS,
  ...SWARM_CONNECT_METHODS,
  ...SWARM_MESSAGING_METHODS,
  ...SWARM_PUBLISH_METHODS,
  ...SWARM_FEED_METHODS,
  ...SWARM_ACT_METHODS,
  ...SWARM_STORAGE_METHODS,
]);

// The permission-free ones: the key is a rate, never authority.
const PERMISSION_FREE = new Set(['swarm_readChunk', 'swarm_readData', 'swarm_readSingleOwnerChunk']);
// The reads whose answer no grant decides, served while the grants can't be
// read (`swarm_getCapabilities` reports the grant itself, so it isn't one).
const GRANT_FREE_READS = new Set([...PERMISSION_FREE, 'swarm_readFeedEntry', 'swarm_listFeeds']);

// A method whose only use of the key comes before any wait: the answer is
// checked against the key in the same run as it goes out, with nothing to
// resolve again.
const NO_WAIT = new Set(['swarm_listFeeds']);

// The sends a site's messaging rule may answer.
const SEND_METHODS = new Set(['swarm_sendPss', 'swarm_sendGsoc']);

// The uploads a site's publish rule may answer.
const UPLOAD_METHODS = new Set([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_publishSingleOwnerChunk',
]);

// The writes that need publishing set up, and the node's reasons that say
// it isn't (`checkSwarmPreFlight`): a failure for one of them takes the
// user to the setup screen, as the chrome's swarm-provider.js did.
const SETUP_ROUTED = new Set([
  ...UPLOAD_METHODS,
  ...SEND_METHODS,
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
]);
const SETUP_REASONS = new Set(['node-stopped', 'node-not-ready', 'ultra-light-mode', 'no-usable-stamps']);

// What a messaging prompt may show of a topic: what the method accepts.
const MAX_TOPIC_BYTES = 256;
// What a publish prompt may show of the page's own text (a content type, a
// name): one bound for each, past which it isn't shown. A path is shown only
// as the method accepts it (`LIMITS.maxPathBytes`), and at most three.
const MAX_VIEW_TEXT_BYTES = 256;
const MAX_VIEW_PATH_BYTES = 100;
const VIEW_PATHS = 3;
// What a feed prompt may show of the page's own text: a feed name as the
// methods accept one, and a chunk identifier as 64 hex characters.
const MAX_FEED_NAME = 64;
// How often a feed prompt is shown again because the new identity it showed
// was taken meanwhile, before the request fails.
const MAX_FEED_PROMPTS = 3;
const IDENTIFIER = /^[0-9a-fA-F]{64}$/;

// The chrome's answer while the Identity & Wallet switch is off.
const DISCONNECTED = Object.freeze({ code: 4900, message: 'Swarm provider is not available' });
// The answer while main holds no Swarm grants it can use: the identity
// core's load of them failed, or the core gave up (core/grants.js).
const GRANTS_UNAVAILABLE = Object.freeze({
  code: 4900,
  message: 'Swarm permissions are not available',
  data: Object.freeze({ reason: 'grants_unavailable' }),
});
// A keyless document's answer to a method that uses the key, as the chrome
// refused a keyless page's site methods (design 0011, "Keys").
const NO_ADDRESS = Object.freeze({
  code: 4100,
  message: 'This page has no address to connect from yet',
  data: Object.freeze({ reason: 'no_address' }),
});
// The answers the chrome's swarm-provider.js and swarm-connect.js gave until
// main took their requests, kept for pages.
const NOT_CONNECTED = Object.freeze({ code: 4100, message: 'Origin not authorized. Call swarm_requestAccess first.' });
const CONNECT_REJECTED = Object.freeze({ code: 4001, message: 'User rejected Swarm access' });
const PUBLISH_REJECTED = Object.freeze({ code: 4001, message: 'User rejected publish' });
const FEED_REJECTED = Object.freeze({ code: 4001, message: 'User rejected feed access' });
const UNLOCK_CANCELLED = Object.freeze({ code: 4001, message: 'User cancelled unlock' });
// A feed prompt's choice the site no longer matched, MAX_FEED_PROMPTS times:
// another window changed its identities each time.
const IDENTITY_CHANGED_ELSEWHERE = Object.freeze({
  code: -32603,
  message: "Another window changed this site's publisher identity while you were deciding, so nothing was written. Try the request again.",
});
// A user's write the core refused `signer_changed` twice: its approvals may
// have saved a rule, and a failed history row may stand, but no signed
// update went out.
const PUBLISHER_CHANGED_AGAIN = Object.freeze({
  code: -32603,
  message: "The publisher changed again. This request didn't publish a signed update. Check your saved permissions and retry.",
});
// A fixed feed whose signing identity the core reads with an owner that no
// row of the site's identities shows, read twice.
const PUBLISHER_UNCONFIRMED = Object.freeze({
  code: -32603,
  message: "Freedom couldn't confirm this feed's publisher identity, so nothing was written. Try the request again.",
});
const USER_REJECTED = Object.freeze({ code: 4001, message: 'User rejected the request' });
const MANIFEST_UNRESOLVED = Object.freeze({ code: 4900, message: 'Could not refresh this app’s permission manifest' });
// A site disconnected while its request waited: main's answer once its
// prompt is done (executeSwarmMethod's notConnected()), and the core's.
const NO_LONGER_CONNECTED = Object.freeze({
  code: 4100,
  message: 'The origin is not authorized for this operation',
  data: Object.freeze({ reason: 'not_connected' }),
});
// As main answers a request Agent custody refuses.
const AGENT_CUSTODY = Object.freeze({
  code: 4100,
  message: 'The origin is not authorized for this operation',
  data: Object.freeze({ reason: 'agent_custody' }),
});
// A send its rule answered, whose rule was turned off before it went out.
const RULE_OFF = Object.freeze({
  code: 4100,
  message: 'The origin is not authorized for this operation',
  data: Object.freeze({ reason: 'not_auto_approved' }),
});
// swarm_subscribe's `history` (#1157), refused before any prompt with the
// answers main's service gives: one that isn't a boolean, and a PSS mailbox
// on a node known to have none.
const HISTORY_NOT_BOOLEAN = Object.freeze({
  code: -32602,
  message: 'history must be a boolean',
  data: Object.freeze({ reason: 'invalid_params' }),
});
const HISTORY_UNAVAILABLE = Object.freeze({
  code: -32602,
  message: 'history is not available on this node',
  data: Object.freeze({ reason: 'unsupported_option', option: 'history' }),
});
const INTERNAL_ERROR_CODE = -32603;
// The key a keyless document's permission-free reads are rated on.
const KEYLESS_BUCKET = '';

const error = (base) => ({ error: { ...base, ...(base.data ? { data: { ...base.data } } : {}) } });

// Whether the node may have Ant's PSS mailbox, as swarm_getCapabilities'
// `pssHistory` says: Freedom's own antd, or, while the node is still
// starting, one Ant may yet spawn.
function pssHistoryPossible() {
  const ant = require('../ant-manager');
  return ant.isNodeSettled() ? ant.isBundledAntNode() === true : ant.isManagedAntNode() === true;
}

function failure(err, fallback) {
  const message = typeof err?.message === 'string' && err.message ? err.message : fallback;
  return { code: INTERNAL_ERROR_CODE, message };
}

/** Whether `value` is a promise (any thenable). */
function isThenable(value) {
  return (typeof value === 'object' || typeof value === 'function') && typeof value?.then === 'function';
}

/**
 * `next(value)`: in this run for a plain value, once it resolves for a
 * promise. The feed store's ops answer with promises (feed-store.js
 * `coreOps`, the core's store); a plain answer (a test's stub) is never
 * awaited, so its checks and writes stay in one run.
 */
function andThen(value, next) {
  return isThenable(value) ? value.then(next) : next(value);
}

const documentKeyOf = (requester) => `${requester.guest}:${requester.navigation}`;

/** A message's size, as the chrome's prompt showed it, or null. */
function payloadBytes(data) {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf-8');
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) return data.byteLength;
  if (data && typeof data === 'object' && data.type === 'Buffer' && Array.isArray(data.data)) return data.data.length;
  return null;
}

// The page's text, if it is a string within `max` UTF-8 bytes.
const boundedText = (value, max) =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf-8') <= max ? value : undefined;

/**
 * The publish prompt's view (design 0011, "What a prompt shows"): the method
 * and the kind of upload, main's own; of the page's, the sizes main measured,
 * and its text only as far as each field's bound: a data upload's content
 * type and name, the first paths of a files upload, each as the method
 * accepts a path, and a page-signed chunk's owner, as the method accepts an
 * owner.
 */
function publishView(method, params) {
  if (method === 'swarm_publishFiles') {
    const files = Array.isArray(params?.files) ? params.files : [];
    let size = 0;
    const paths = [];
    for (const file of files) {
      size += payloadBytes(file?.bytes) ?? 0;
      if (paths.length < VIEW_PATHS) {
        const shown = boundedText(file?.path, MAX_VIEW_PATH_BYTES);
        if (shown !== undefined) paths.push(shown);
      }
    }
    return { method, kind: 'files', count: files.length, size, paths };
  }
  const size = payloadBytes(params?.data) ?? 0;
  if (method === 'swarm_publishChunk') return { method, kind: 'chunk', size };
  if (method === 'swarm_publishSingleOwnerChunk') {
    // The key the page signed it with, as the method accepts an owner;
    // Freedom signs nothing.
    const owner = typeof params?.owner === 'string' ? params.owner.replace(/^0x/, '') : '';
    const view = { method, kind: 'soc', size };
    if (/^[0-9a-fA-F]{40}$/.test(owner)) view.owner = `0x${owner}`;
    return view;
  }
  const view = { method, kind: 'data', size };
  const contentType = boundedText(params?.contentType, MAX_VIEW_TEXT_BYTES);
  if (contentType !== undefined) view.contentType = contentType;
  const name = boundedText(params?.name, MAX_VIEW_TEXT_BYTES);
  if (name !== undefined) view.name = name;
  return view;
}

// The ACT prompt's view: main's canonical request (describeActRequest),
// never the page's text.
function actView(described) {
  const { request } = described;
  return {
    method: 'swarm_openAct',
    publisher: described.publicKey,
    address: described.address,
    granted: described.granted === true,
    reference: request.reference,
    historyAddress: request.historyAddress,
    ...(request.timestamp !== undefined && { timestamp: request.timestamp }),
    ...(request.path !== undefined && { path: request.path }),
  };
}

// The ACT prompt's "Always allow", as the user left it: absent leaves the
// site's grant as it is.
const actChoice = (raw) =>
  Object.keys(raw).every((name) => name === 'alwaysAllow') &&
  (raw.alwaysAllow === undefined || typeof raw.alwaysAllow === 'boolean')
    ? { alwaysAllow: raw.alwaysAllow }
    : null;

// "Always allow", where a prompt offers it, and nothing else.
const alwaysAllowChoice = (raw) =>
  Object.keys(raw).every((name) => name === 'alwaysAllow') &&
  (raw.alwaysAllow === undefined || typeof raw.alwaysAllow === 'boolean')
    ? { alwaysAllow: raw.alwaysAllow === true }
    : null;

/**
 * The messaging prompt's view (design 0011, "What a prompt shows"): the
 * method and the prompt's mode, main's own; the page's topic, as the
 * method accepts it, and the message's size. Nothing else of the page's.
 */
function messagingView(method, params, grantMode) {
  const view = { method, grantMode };
  const topic = params?.topic;
  if (typeof topic === 'string' && topic.length > 0 && Buffer.byteLength(topic, 'utf-8') <= MAX_TOPIC_BYTES) view.topic = topic;
  if (SEND_METHODS.has(method)) {
    const size = payloadBytes(params?.data);
    if (size !== null) view.size = size;
  }
  return view;
}

const BATCH_HEX = /^[0-9a-f]{64}$/;
const OWNER_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const isByte = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 255;
const textOrNull = (value) => value === null || typeof value === 'string';

/**
 * The core's description of an add (`swarm.describe`, freedom-core #681,
 * main's #1416 `describeAddBatch`), as main's add prompt takes it: its
 * eleven members, each of its type, or null. What the core read on Gnosis
 * (owner, depth, size, expiry, whether a quorum or a proof verified it),
 * whether this site added the batch before, and the relay the page named
 * as WHATWG's URL reads it, with its host.
 */
function storageBatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const batch = {
    batchId: value.batchId,
    owner: value.owner,
    depth: value.depth,
    bucketDepth: value.bucketDepth,
    immutable: value.immutable,
    capacityBytes: value.capacityBytes,
    expiresAt: value.expiresAt,
    relay: value.relay,
    relayHost: value.relayHost,
    verified: value.verified,
    addedBefore: value.addedBefore,
  };
  const ok =
    typeof batch.batchId === 'string' &&
    BATCH_HEX.test(batch.batchId) &&
    typeof batch.owner === 'string' &&
    OWNER_ADDRESS.test(batch.owner) &&
    isByte(batch.depth) &&
    isByte(batch.bucketDepth) &&
    typeof batch.immutable === 'boolean' &&
    Number.isSafeInteger(batch.capacityBytes) &&
    batch.capacityBytes >= 0 &&
    textOrNull(batch.expiresAt) &&
    textOrNull(batch.relay) &&
    textOrNull(batch.relayHost) &&
    typeof batch.verified === 'boolean' &&
    typeof batch.addedBefore === 'boolean';
  return ok ? batch : null;
}

/**
 * The storage prompt's view (design 0011, "What a prompt shows"; #1416's
 * three modes): the method and the mode, main's own; for an add, the core's
 * description of the batch (`storageBatch`). Nothing of the page's params:
 * a sign-in's message is the core's, built after the prompt for the page's
 * own origin.
 */
function storageView(method, grantMode, batch = null) {
  if (grantMode || method !== 'swarm_addBatch') return { method, grantMode };
  return { method, grantMode, batch };
}

// A feed name as the methods accept one (`validateFeedName`), or undefined.
function feedName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FEED_NAME || value.includes('/')) return undefined;
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) < 32) return undefined;
  return value;
}

// A publisher identity as a feed prompt shows it: main's own fields.
function identityView(identity) {
  return {
    id: String(identity.id),
    mode: String(identity.mode),
    label: typeof identity.label === 'string' ? identity.label : '',
    owner: typeof identity.owner === 'string' ? identity.owner : null,
    shared: identity.shared === true,
    stored: identity.stored !== false,
    unavailable: identity.unavailable === true,
  };
}

/**
 * The feed prompt's view (design 0011, "What a prompt shows"): the method
 * and the rule it offers, main's own; the site's publisher identities and
 * their owners, the active one, and a new app-scoped one the user may pick
 * instead, main's own too; and of the page's, the feed's name, the chunk's
 * identifier or the public keys of a shared-secrets request, only as the
 * method accepts them. A fixed feed's prompt also names its publisher
 * (`publisher`, set by the caller: `feedPublisher`).
 */
function feedView(method, params, state, preview) {
  const view = { method, mode: FEED_RULES[method] };
  if (view.mode === 'feeds') {
    const name = feedName(method === 'swarm_updateFeed' ? params?.feedId : params?.name);
    if (name !== undefined) view.name = name;
  } else if (method === 'swarm_writeSingleOwnerChunk' && typeof params?.identifier === 'string' && IDENTIFIER.test(params.identifier)) {
    view.identifier = params.identifier;
  } else if (method === 'swarm_deriveSharedSecrets') {
    // The keys as main's own check of the request reads them.
    view.publicKeys = params.publicKeys;
  }
  view.identities = (Array.isArray(state?.identities) ? state.identities : []).map(identityView);
  view.newIdentity = identityView({ ...preview, stored: false });
  const active = view.identities.find((identity) => identity.id === state?.activeIdentityId && !identity.unavailable);
  view.activeIdentityId = active ? active.id : view.newIdentity.id;
  return view;
}

/** Whether two owners are one address, whatever their case; two missing ones are. */
function sameOwner(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether a fixed feed's signer (`feedPublisher`'s reading) is another
 * wallet's feed (freedom-cored 0.50.0, freedom-core #744, deviation
 * `feed-other-owner`): the key its writes sign with and the owner its record
 * names are both addresses, and differ, in any case. Either missing decides
 * nothing: the core compares only owners it has.
 */
function ownedElsewhere(signer) {
  return typeof signer?.owner === 'string' && typeof signer.storedOwner === 'string' && !sameOwner(signer.owner, signer.storedOwner);
}

/**
 * Whether `err` is the vault's being locked, as the core and its stores say
 * it: `vault_locked` (a rule's grant refused `rule_signer_locked`, with
 * nothing written), or an identity read's or op's own words for it.
 */
function lockFailure(err) {
  if (err?.code === 'vault_locked' || err?.data?.reason === 'rule_signer_locked') return true;
  const message = typeof err?.message === 'string' ? err.message : '';
  return /^Vault must be unlocked\b/.test(message) || message === 'Vault is locked' || message === 'The vault is locked';
}

/**
 * Whether the core refused a write the site's rule answered (`approval:
 * auto`) because the rule doesn't cover it (freedom-cored 0.49.0,
 * freedom-core #753): `not_auto_approved` with the owners (`rule`,
 * `expected`, `actual`), or plain (the rule didn't cover the request when
 * it came, or was turned off since). Either can come after the request
 * started: a `failed` row, the node's stamps and the feed's lookups, a
 * large entry's bytes. The prompt that follows reads the site afresh, the
 * feed's signing identity from the core, so it needs neither owner.
 */
function ruleRefusal(out) {
  return out?.error?.code === 4100 && out.error.data?.reason === 'not_auto_approved';
}

/**
 * The feed a fixed write names, as the core looks it up
 * (fc-swarm-provider's feed_write.rs): an update's `feedId`, any non-empty
 * string; an entry's `name`, only as `feedName` accepts one. Undefined for
 * input the core refuses before it looks.
 */
function fixedFeedName(method, params) {
  if (method === 'swarm_updateFeed') {
    return typeof params?.feedId === 'string' && params.feedId.length > 0 ? params.feedId : undefined;
  }
  return feedName(params?.name);
}

// A feed entry's largest data, publishData's (fc-swarm-provider's
// `MAX_DATA_BYTES`, deviation `feed-entry-bound`): past it, `payload_too_large`.
const FEED_ENTRY_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Whether the core refuses a fixed write's params before it looks up the
 * feed or signs anything (fc-swarm-provider's feed_write.rs, `update` and
 * `entry`, in their order): no feed it names (`fixedFeedName`); an update
 * whose reference isn't 64 hex digits (`invalid_reference`); an entry with
 * no data, data of no form the core reads (`dataLength`: a string, a
 * `Uint8Array`, an `ArrayBuffer`, a `{ type: 'Buffer', data }`), more than
 * 10 MiB of it (`payload_too_large`), or an index that isn't nullish or a
 * non-negative integer. Main answers no such write itself (no missing feed,
 * no publisher that can't sign, no other wallet's feed): the core's own
 * refusal comes first. Only such a write can go without the owner it would
 * sign as.
 */
function refusedBeforeLookup(method, params) {
  if (fixedFeedName(method, params) === undefined) return true;
  if (method === 'swarm_updateFeed') {
    return !(typeof params?.reference === 'string' && /^[0-9a-fA-F]{64}$/.test(params.reference));
  }
  const size = require('../core/swarm-typed').dataLength(params.data);
  if (size === null || size > FEED_ENTRY_MAX_BYTES) return true;
  const { index } = params;
  return !(index === undefined || index === null || (Number.isInteger(index) && index >= 0));
}

// The storage helpers' params (#1600, #1611), as the core checks them when
// the request runs: `fc-swarm-provider` `methods/storage.rs`
// `sign_in_params` (swarm_signIn: the keys, the nonce, the expiry, then the
// page's origin, `sign_in.rs` `WebOrigin::of`) and `methods/add_batch.rs`
// `add_params` (swarm_addBatch: the keys, `normalize_batch_id`, then
// `validate_relay`), in their order, with their exact errors. Main refuses
// such a request before its manifest sheet, its grant prompt and any grant
// or rule it would write, so an invalid request leaves nothing behind; the
// core still checks it at execution. A mirror until the core offers a
// params-only check main can ask instead (a freedom-core follow-up): change
// it with those functions. It reads every shape page-requests admits
// (`shared/page-request-bounds.js`) as the typed form carries it to the core
// (`swarm-typed.js` `writePageParams`, where neither helper has a data
// position): strings, numbers, booleans, BigInts, `undefined`, `null`,
// bytes (a `Uint8Array`, an `ArrayBuffer`), arrays and plain objects, a
// `{ type: 'Buffer', data }` among them. Anything else goes on to the core.
const STORAGE_PARAM_KEYS = Object.freeze({
  swarm_signIn: Object.freeze(['nonce', 'expirationTime']),
  swarm_addBatch: Object.freeze(['batchId', 'relay']),
});
// sign_in.rs `nonce_ok`, `rfc3339`; add_batch.rs `normalize_batch_id`.
// The RFC 3339 pattern's parts, for the expiry's time (`signInExpiryMs`).
const SIGN_IN_NONCE = /^[A-Za-z0-9]{8,}$/;
const SIGN_IN_RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;
const BATCH_ID_HEX = /^(0x)?[0-9a-fA-F]{64}$/;

const invalidStorageParams = (reason, message, extra = {}) => ({
  code: -32602,
  message,
  data: { reason, ...extra },
});

// add_batch.rs `is_loopback_host`, sign_in.rs `loopback`.
const loopbackHost = (host) =>
  host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';

// sign_in.rs `WebOrigin::of`: `https://<host>`, or `http://` on a loopback
// host, the host as `url.host` writes one (`host_text`).
function signInWebOrigin(origin) {
  let host;
  let https;
  if (origin.startsWith('https://')) {
    https = true;
    host = origin.slice('https://'.length);
  } else if (origin.startsWith('http://')) {
    https = false;
    host = origin.slice('http://'.length);
  } else {
    return false;
  }
  if (!/^[a-z0-9._:[\]-]+$/.test(host)) return false;
  const colon = host.lastIndexOf(':');
  const hostname = colon !== -1 && !host.endsWith(']') ? host.slice(0, colon) : host;
  return https || loopbackHost(hostname);
}

// add_batch.rs `validate_relay`, through WHATWG's URL as the core's.
function relayRefusal(relay) {
  if (relay === undefined || relay === null) return null;
  if (typeof relay !== 'string') return invalidStorageParams('invalid_relay', 'relay must be a string');
  let url;
  try {
    url = new URL(relay);
  } catch {
    return invalidStorageParams('invalid_relay', 'relay is not a URL');
  }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopbackHost(url.hostname.toLowerCase()))) {
    return invalidStorageParams('invalid_relay', 'relay must be a wss:// URL');
  }
  if (!url.pathname.endsWith('/chunks/stream') || url.search || url.hash || url.username || url.password) {
    return invalidStorageParams('invalid_relay', 'relay must be a …/chunks/stream endpoint');
  }
  return null;
}

// A plain object, as page-requests admits one and the typed form writes it.
const plainParams = (value) =>
  value !== null &&
  typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

// add_batch.rs `own_keys` over `value.rs` `truthy` and `first_key`:
// `Object.keys(params || {})` as far as the check reads it. Nothing for
// falsy params (`0n` and `''` among them) and for a number, a boolean, a
// BigInt or an `ArrayBuffer`; `"0"` for a non-empty string, array or
// `Uint8Array` (a hole counts); an object's own keys in order. Undefined
// for params this doesn't model.
function storageParamKeys(params) {
  if (!params) return [];
  switch (typeof params) {
    case 'string':
      return ['0'];
    case 'number':
    case 'boolean':
    case 'bigint':
      return [];
    case 'object':
      break;
    default:
      return undefined;
  }
  if (Array.isArray(params)) return params.length > 0 ? ['0'] : [];
  if (params instanceof Uint8Array) return params.byteLength > 0 ? ['0'] : [];
  if (params instanceof ArrayBuffer) return [];
  if (plainParams(params)) return Object.keys(params);
  return undefined;
}

// `value.rs` `get`: an object's own property, else undefined.
const storageParam = (params, name) => (plainParams(params) && Object.hasOwn(params, name) ? params[name] : undefined);

const daysFromCivil = (year, month, day) => {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
};

// sign_in.rs `expiry_ms`: the pattern, then the core's `Date.parse`
// (`stores/history.rs` `date_parse`) for what the pattern takes. Not
// Node's: the core takes the fraction's first three digits before it
// tests hour 24 (`T24:00:00.0001Z` is the next day's midnight), and runs a
// day past the month's end into the next month. NaN for no time.
function signInExpiryMs(text) {
  const m = typeof text === 'string' ? SIGN_IN_RFC3339.exec(text) : null;
  if (!m) return NaN;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const millis = m[7] === undefined ? 0 : Number(`${m[7]}00`.slice(0, 3));
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (hour > 24 || minute > 59 || second > 59) return NaN;
  if (hour === 24 && (minute !== 0 || second !== 0 || millis !== 0)) return NaN;
  let offset = 0;
  if (m[8] !== 'Z') {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return NaN;
    offset = (m[9] === '-' ? -1 : 1) * (oh * 3_600_000 + om * 60_000);
  }
  const ms =
    (daysFromCivil(year, month, 1) + day - 1) * 86_400_000 +
    hour * 3_600_000 +
    minute * 60_000 +
    second * 1000 +
    millis -
    offset;
  return Math.abs(ms) <= 8_640_000_000_000_000 ? ms : NaN;
}

/**
 * The core's refusal of a storage helper's params (above), or null: none,
 * or not one this models (the core answers it). `origin` is the origin the
 * core reads (the page context's, the requester's key), `now` its clock.
 */
function storageParamsRefusal(method, params, origin, now = Date.now()) {
  const known = STORAGE_PARAM_KEYS[method];
  if (!known) return null;
  const keys = storageParamKeys(params);
  if (keys === undefined) return null;
  const unknown = keys.find((key) => !known.includes(key));
  if (unknown !== undefined) {
    return invalidStorageParams('unsupported_option', `unknown parameter "${unknown}"`, { option: unknown });
  }
  const field = (name) => storageParam(params, name);
  if (method === 'swarm_addBatch') {
    const batchId = field('batchId');
    if (typeof batchId !== 'string' || !BATCH_ID_HEX.test(batchId)) {
      return invalidStorageParams('invalid_batch_id', 'batchId must be 64 hex characters');
    }
    return relayRefusal(field('relay'));
  }
  const nonce = field('nonce');
  if (typeof nonce !== 'string' || !SIGN_IN_NONCE.test(nonce)) {
    return invalidStorageParams('invalid_params', 'nonce must be at least 8 alphanumeric characters');
  }
  const expiry = field('expirationTime');
  if (expiry !== undefined) {
    // The pattern, then a time the core's Date.parse reads, then not past.
    const ms = signInExpiryMs(expiry);
    if (!Number.isFinite(ms)) return invalidStorageParams('invalid_params', 'expirationTime must be an RFC 3339 time');
    if (ms <= now) return invalidStorageParams('invalid_params', 'expirationTime is in the past');
  }
  if (typeof origin !== 'string' || signInWebOrigin(origin)) return null;
  let parses = true;
  try {
    new URL(origin);
  } catch {
    parses = false;
  }
  return parses
    ? invalidStorageParams('unsupported_origin', 'Only https pages can sign in')
    : invalidStorageParams('unsupported_origin', 'Only web pages can sign in');
}

// The core's refusal of an add's own params (add_batch.rs `add_params`,
// `validate_relay`): -32602 for a key it doesn't take, a batch id or a relay.
const STORAGE_PARAM_REASONS = new Set(['unsupported_option', 'invalid_batch_id', 'invalid_relay']);
const paramsRefusal = (err) => err?.code === -32602 && STORAGE_PARAM_REASONS.has(err?.data?.reason);

/**
 * Whether the core refused a write the user approved because it would sign
 * as another owner than the approved one (freedom-core #756): 4100
 * `signer_changed`, `{ expected, actual }`, before any signature.
 */
function signerChanged(out) {
  return out?.error?.code === 4100 && out.error.data?.reason === 'signer_changed';
}

/**
 * What the user may pick on a feed prompt: one of the view's usable
 * identities, or its new one; and "always allow". A raw single-owner chunk
 * needs an identity only this site uses (SW-1), so a shared one isn't a
 * choice for it, as the chrome's prompt kept its Allow off. A fixed feed's
 * prompt (`publisher` in the view) offers no identity: its write signs with
 * the feed's own, whatever is picked; "always allow" only for a publisher
 * Freedom found, which can sign.
 */
function feedChoices(view) {
  const fixed = Object.hasOwn(view, 'publisher');
  return (raw) => {
    if (!Object.keys(raw).every((name) => name === 'identity' || name === 'alwaysAllow')) return null;
    if (raw.alwaysAllow !== undefined && typeof raw.alwaysAllow !== 'boolean') return null;
    if (fixed) {
      if (raw.identity !== undefined) return null;
      if (raw.alwaysAllow === true && (!view.publisher || view.publisher.unavailable)) return null;
      return { identity: null, alwaysAllow: raw.alwaysAllow === true };
    }
    const picked = [...view.identities, view.newIdentity].find((identity) => identity.id === raw.identity);
    if (!picked || picked.unavailable) return null;
    if (view.method === 'swarm_writeSingleOwnerChunk' && picked.shared) return null;
    return { identity: picked.id, alwaysAllow: raw.alwaysAllow === true };
  };
}

function defaultDependencies() {
  const permissions = () => require('../swarm/swarm-permissions');
  const manifests = () => require('../swarm/permission-manifests');
  const feeds = () => require('../swarm/feed-store');
  // page-swarm-core.js's deps, made at their first use.
  let core = null;
  const backend = () => {
    if (core === null) core = require('./page-swarm-core').swarmCoreDependencies();
    return core;
  };
  return {
    identityWalletEnabled: () => require('../settings-store').loadSettings()?.enableIdentityWallet === true,
    // page-swarm-core.js's: each method a `swarm.request`.
    execute: (...args) => backend().execute(...args),
    // The grants the identity core writes (design 0012, APB-3), read as main
    // last read them; each write under `page` with the requester's
    // PageContext.
    grantsLoaded: () => permissions().whenLoaded(),
    getPermission: (key) => permissions().getPermission(key),
    // Whether the core last confirmed the site connected: a miss then is
    // uncertain, and asked of the core.
    wasConnected: (key) => permissions().wasConnected(key),
    // `connect` once per connection the core confirms, to the request that
    // claims it.
    connectionMark: () => permissions().connectionMark(),
    claimConnection: (key, mark) => permissions().claimConnection(key, mark),
    connectionStands: (key, arrival) => permissions().connectionStands(key, arrival),
    // The core's answer, for a write made only if the site holds something.
    confirmPermission: (key) => permissions().confirmPermission(key),
    // Before the site's signer can change: its feed rule off, confirmed.
    feedRuleOffFirst: (key, page) => permissions().feedRuleOffFirst(key, { page }),
    grantPermission: (key, page) => permissions().grantPermission(key, { page }),
    updateLastUsed: (key, page) => permissions().updateLastUsed(key, { page }),
    grantMessaging: (key, page) => permissions().grantMessaging(key, { page }),
    describeActRequest: (key, params, record) => permissions().describeActRequest(key, params, record),
    hasActGrant: (key, publisher) => permissions().hasActGrant(key, publisher),
    grantActPublisher: (key, publisher, page) => permissions().grantActPublisher(key, publisher, { page }),
    revokeActPublisher: (key, publisher, page) => permissions().revokeActPublisher(key, publisher, { page }),
    // `beforeWrite`: the request's last check, right before the core's
    // write (`writeUnderKey`'s guard).
    grantStorage: (key, page, beforeWrite) => permissions().grantStorage(key, { page, beforeWrite }),
    // A storage grant the request just made, taken back when the core then
    // refused its params (swarm-permissions.js `takeBackStorage`).
    takeBackStorage: (key, page) => permissions().takeBackStorage(key, { page }),
    // The core's `swarm.describe` of an add (page-swarm-core.js, freedom-core
    // #681), under the request's PageContext.
    describeAddBatch: (params, key, request) => backend().describeAddBatch(params, key, request),
    getAutoApprove: (key, type) => permissions().getAutoApprove(key, type),
    // `extra`: a feed or signing rule's `signerActive` (swarm-permissions.js).
    setAutoApprove: (key, type, enabled, page, extra = {}) =>
      permissions().setAutoApprove(key, type, enabled, { ...extra, page }),
    // The identity a feed's writes sign with, and its owner (freedom-core
    // #756): a fixed feed's publisher.
    feedSigningIdentity: (key, name) => feeds().coreOps.getFeedSigningIdentity(key, name),
    lockOrigin: (key, task) => require('../swarm/origin-mutation-lock').withOriginLock(key, task),
    // The check and the decide each take the key's lock themselves: never
    // called inside `lockOrigin`, which would wait on itself.
    checkManifest: (request) => manifests().checkPageManifest(request),
    decideManifest: (key, token, outcome, guard) => manifests().decidePageManifest(key, token, outcome, guard),
    releaseManifest: (token) => manifests().releasePageManifest(token),
    guestContents: (id) => require('electron').webContents.fromId(id),
    inCustody: (guest) => require('./page-custody').guestInCustody(guest),
    endDocumentSubscriptions: (document) => backend().endDocumentSubscriptions(document),
    endDocumentSubscription: (document, id) => backend().endDocumentSubscription(document, id),
    isVaultUnlocked: () => require('../identity-manager').isVaultUnlocked(),
    // The feed prompt's ops: the core's `swarm.identities` shell ops
    // (feed-store.js `coreOps`, design 0015, D3 and D7), each a promise,
    // `source` always the user's.
    hasFeedGrant: (key) => feeds().coreOps.hasFeedGrant(key),
    identityState: (key) => feeds().coreOps.getOriginIdentityStateWithOwners(key),
    previewIdentity: (key) => feeds().coreOps.previewAppScopedIdentity(key),
    createIdentityAt: (key, index) =>
      feeds().coreOps.createAppScopedIdentityAt(key, index, { activate: true }),
    ensureAntWalletIdentity: (key) => feeds().coreOps.ensureAntWalletIdentity(key, { activate: true }),
    activateIdentity: (key, id) => feeds().coreOps.activateIdentity(key, id),
    assertFeedGrantable: (key) => feeds().coreOps.assertFeedGrantable(key),
    grantFeedAccess: (key) => feeds().coreOps.grantFeedAccess(key),
    routeToSetup: (requester, reason) => {
      const { BrowserWindow } = require('electron');
      const win = BrowserWindow.fromId(requester.window);
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send(require('../../shared/ipc-channels').SWARM_PUBLISH_SETUP_NEEDED, {
        origin: requester.key,
        reason,
      });
    },
  };
}

/**
 * @param {object} [deps] injected for tests; each defaults to main's own.
 * @returns {Record<string, (context: object) => Promise<object>>} the
 *   dispatchers, keyed `swarm:<method>`, for `createPageRequests`.
 */
function createSwarmDispatchers(deps = {}) {
  const {
    identityWalletEnabled,
    execute,
    grantsLoaded,
    getPermission,
    wasConnected,
    connectionMark,
    claimConnection,
    connectionStands,
    confirmPermission,
    feedRuleOffFirst,
    grantPermission,
    updateLastUsed,
    grantMessaging,
    describeActRequest,
    hasActGrant,
    grantActPublisher,
    revokeActPublisher,
    grantStorage,
    takeBackStorage,
    describeAddBatch,
    getAutoApprove,
    setAutoApprove,
    feedSigningIdentity,
    lockOrigin,
    checkManifest,
    decideManifest,
    releaseManifest,
    guestContents,
    inCustody,
    endDocumentSubscriptions,
    endDocumentSubscription,
    isVaultUnlocked,
    hasFeedGrant,
    identityState,
    previewIdentity,
    createIdentityAt,
    ensureAntWalletIdentity,
    activateIdentity,
    assertFeedGrantable,
    grantFeedAccess,
    routeToSetup,
  } = { ...defaultDependencies(), ...deps };

  /**
   * The backend's call (page-swarm-core.js, SWM-7): `method`, `params`, the
   * key, `meta` and the request, `{ context, approval }`: the page
   * request's PageContext, signal and answer, and how main approved it, `auto` for the site's
   * rule, `user` for main's prompt, and null for a method without approval.
   */
  const executeFor = (context, approval, method, params, key, meta) =>
    execute(method, params, key, meta, { context, approval });

  // document key -> { eager, promise }: the manifest check, once per document.
  const manifestChecks = new Map();
  // The documents whose end main is listening for.
  const armed = new Set();

  // Whether the agent holds the tab now. Unknown custody counts as custody:
  // no rule answers for it.
  const custody = (guest) => {
    try {
      return inCustody(guest) === true;
    } catch {
      return true;
    }
  };

  // What outlives a request but not its document ends with the document:
  // its manifest check and its subscriptions.
  function armDocument(context) {
    const document = documentKeyOf(context.requester);
    if (armed.has(document)) return;
    armed.add(document);
    context.onDocumentEnded(() => {
      armed.delete(document);
      manifestChecks.delete(document);
      try {
        endDocumentSubscriptions(document);
      } catch {
        // Nothing left to end.
      }
    });
  }

  /**
   * A grant write on the user's decision, for the requester's key: under the
   * key's lock (as the chrome's writes were), the name checked again inside
   * it, then the document's key, and in the same run the write leaves for
   * the identity core under `page`, with the PageContext read there (design
   * 0012, APB-3). Resolves null once the core has answered and main has
   * read the key back, or the request's refusal with nothing written: the
   * name or the document's key moved (keyless), or the write answered
   * false, which each grant write (updateLastUsed, setAutoApprove,
   * grantMessaging, grantActPublisher) does only for a site the core
   * answers has no connection, disconnected while the request waited: each
   * asks the core inside the lock (swarm-permissions.js
   * `confirmPermission`), not main's mirror. A write that fails, or whose
   * site the core can't be asked about, rejects.
   */
  function writeUnderKey(context, keyless, write, recheck = null) {
    return lockOrigin(context.requester.key, async () => {
      if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
      if (!context.holdsKey()) return error(NO_ADDRESS);
      // What could have gone stale while the request waited (a sign-in's
      // expiry), read here and again by the writer right before the core's
      // write, after its own read (`beforeWrite`): its refusal, and nothing
      // written.
      let stale = null;
      const beforeWrite = () => {
        stale = recheck?.() ?? null;
        return stale === null;
      };
      if (!beforeWrite()) return { error: stale };
      const wrote = await write(context.pageContext(), beforeWrite);
      if (stale) return { error: stale };
      if (wrote === false) return error(NO_LONGER_CONNECTED);
      return null;
    });
  }

  /**
   * The site's grant before a method that needs the connection: the
   * mirror's record when it holds one, read in this turn. A miss for a site
   * the core last confirmed connected is uncertain: a narrowing write (a
   * switch turned off) hides the record while it is out, an
   * `approval.changed` forgets it until its read lands, a read that failed
   * leaves it unread. That miss is asked of the core under the site's lock,
   * which waits for the change of the site in flight, then the name is
   * checked again. The caller decides the connection, and whether a tier's
   * prompt is needed, from that one record; rules and effects are still
   * checked live later. The grant is never hidden for this. Resolves `{
   * record }` (null: not connected) or `{ refused }`: the core couldn't be
   * asked (nothing opened), or the name moved.
   */
  async function observeGrant(context, nameCheck) {
    const key = context.requester.key;
    const mirrored = getPermission(key);
    if (mirrored || !wasConnected(key)) return { record: mirrored };
    let record;
    try {
      record = await lockOrigin(key, () => confirmPermission(key));
    } catch {
      return { refused: error(GRANTS_UNAVAILABLE) };
    }
    if (!(await context.nameHolds(nameCheck))) return { refused: error(NO_ADDRESS) };
    return { record };
  }

  /** `eager`: a requestAccess's check (connecting), else another call's. */
  async function refreshManifest(context, keyless, eager) {
    const { requester } = context;
    // Before the check: a connection the sheet makes comes after it.
    const mark = connectionMark();
    let result;
    try {
      result = await checkManifest({ key: requester.key, url: requester.url, guest: guestContents(requester.guest), eager });
    } catch (err) {
      return { error: failure(err, 'Could not check this app’s permission manifest') };
    }
    if (result?.kind === 'unresolved') return { error: { ...MANIFEST_UNRESOLVED } };
    if (result?.kind !== 'consent') return { ok: true };
    // The consent is this request's: it goes when the request is done with
    // it, however that ends (a decision, a refusal, its prompt closed by a
    // navigation, its deadline or its window), and if main answers the
    // request first.
    const release = () => {
      try {
        releaseManifest(result.token);
      } catch {
        // Gone already.
      }
    };
    const signal = context.signal;
    signal?.addEventListener?.('abort', release, { once: true });
    try {
      const outcome = await decideConsent(context, keyless, result);
      // The sheet connected the site ("Allow all" or "ask each time") on
      // another call than a requestAccess, which tells its pages itself: told
      // here, as the connect prompt's are (#1158), once per connection the
      // core confirmed (`claimConnection`), never for one another tab made.
      const arrival = outcome.ok && !eager ? claimConnection(requester.key, mark) : 0;
      if (arrival) announceConnect(context, arrival);
      // A sheet was shown: a wait, after which what a request read before it
      // is read again (storage's add).
      return { ...outcome, sheet: true };
    } finally {
      signal?.removeEventListener?.('abort', release);
      release();
    }
  }

  async function decideConsent(context, keyless, result) {
    const { requester } = context;
    if (!(await context.nameHolds(keyless))) return { error: error(NO_ADDRESS).error };
    const decision = await context.prompt({
      kind: 'swarm.manifest',
      view: { model: result.model },
      // The one thing the user picks: managed by the manifest, or one by one.
      choices: (raw) =>
        Object.keys(raw).every((name) => name === 'outcome') && (raw.outcome === 'allow' || raw.outcome === 'individual')
          ? { outcome: raw.outcome }
          : null,
    });
    if (decision.error) return { error: decision.error };
    // Closed some other way: asked again on the next request.
    if (decision.closed) return { error: { ...USER_REJECTED } };
    const outcome = decision.approve === true ? decision.choices.outcome : 'deny';
    // An allow that turns on an automatic rule binds it to the site's signer
    // only with the vault unlocked (freedom-cored 0.49.0, freedom-core #753):
    // decided while locked, the rule covers nothing until the user's next
    // "Always allow". So the vault is unlocked first, on main's own prompt;
    // cancelled, the decision still goes, and that write asks.
    const enables = (result.model?.changed || []).map((row) => row?.key).find((rule) => rule === 'feeds' || rule === 'signing');
    if (outcome === 'allow' && enables) {
      const locked = await unlockFirst(context, keyless, enables);
      if (locked && locked.error?.message !== UNLOCK_CANCELLED.message) return { error: locked.error };
    }
    let decided;
    try {
      decided = await decideManifest(requester.key, result.token, outcome, {
        recheck: () => context.nameHolds(keyless),
        holds: () => context.holdsKey(),
      });
    } catch (err) {
      return { error: failure(err, 'Could not save the permission manifest decision') };
    }
    if (decided?.refused) return { error: error(NO_ADDRESS).error };
    // A denial stands for the document, as the chrome kept it.
    if (!decided?.allowed) return { error: { ...USER_REJECTED }, keep: true };
    return { ok: true };
  }

  // The manifest check, once per document, as the chrome's was per
  // navigation; an eager one (connecting) once more if only a lazy one ran.
  // One that failed is tried again by the next request.
  async function manifestFresh(context, keyless, eager) {
    const document = documentKeyOf(context.requester);
    armDocument(context);
    let cached = manifestChecks.get(document);
    if (!cached || (eager && !cached.eager)) {
      cached = { eager, promise: refreshManifest(context, keyless, eager) };
      manifestChecks.set(document, cached);
    }
    const outcome = await cached.promise;
    if (outcome.error && !outcome.keep && manifestChecks.get(document) === cached) manifestChecks.delete(document);
    return outcome;
  }

  /**
   * A connection the request claimed (`claimConnection`, its number
   * `arrival`), told as `connect` once main has answered the request
   * (`whenAnswered`, which no document's end cancels: a request whose
   * document goes is answered too). The wait is outside the key's event
   * queue (page-requests.js `inGrantOrder`), which the site's wallet and
   * Radicle events share with `disconnect` (registerSwarmPageEvents): a
   * prompt left open in a background tab holds none of them. Then, in that
   * queue, the job tells the document that asked if the answer reached it
   * (a result or an error: the connection exists once the core holds it),
   * then every other live document of the key, however the request ended.
   * A removal confirmed before the delivery starts supersedes it
   * (`connectionStands`), so it tells nothing of a connection already gone;
   * one confirmed once the delivery has started is told after it.
   */
  function announceConnect(context, arrival) {
    const { requester } = context;
    const key = requester.key;
    Promise.resolve(context.whenAnswered())
      .then((answered) => context.inGrantOrder(key, () => deliverConnect(context, arrival, answered)))
      .catch(() => {});
  }

  // `announceConnect`'s delivery, in the key's event queue.
  async function deliverConnect(context, arrival, answered) {
    const { requester } = context;
    const key = requester.key;
    if (!connectionStands(key, arrival)) return;
    const others = context
      .liveDocuments()
      .filter((doc) => doc.key === key && !(doc.guest === requester.guest && doc.navigation === requester.navigation));
    if (answered?.delivered === true) await context.sendEvent(requester, 'connect', { origin: key });
    for (const doc of others) await context.sendEvent(doc, 'connect', { origin: key });
  }

  // Permission-free: the document's key as it stands, resolving nothing.
  async function permissionFree(context) {
    const { requester, method, params } = context;
    return executeFor(context, null, method, params, requester.key || KEYLESS_BUCKET);
  }

  // Name-revalidated: before the key's first use, in the same run as it,
  // and after the method's wait.
  async function underKey(context) {
    const { requester, method, params } = context;
    if (!requester.key) return error(NO_ADDRESS);
    const keyless = { keyless: error(NO_ADDRESS) };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    // From here to the method's first use of the key, one run: no other
    // check can end the binding in between.
    if (!context.holdsKey()) return error(NO_ADDRESS);
    const out = await executeFor(context, null, method, params, requester.key);
    if (!NO_WAIT.has(method) && !(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    return out;
  }

  async function requestAccess(context) {
    const { requester } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    const keyless = { keyless: error(NO_ADDRESS) };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    // `connect` is told for a connection the core confirms after this mark,
    // once, by the request that claims it (`claimConnection`): its own
    // grant, or its own check's sheet. A site connected already, its record
    // hidden or forgotten for a moment, is asked nothing and told nothing.
    const mark = connectionMark();
    const manifest = await manifestFresh(context, keyless, true);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, keyless);
    if (grant.refused) return grant.refused;
    if (grant.record) {
      const refused = await writeUnderKey(context, keyless, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } else {
      const decision = await context.prompt({
        kind: 'swarm.connect',
        view: {},
        choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
      });
      if (decision.error) return { error: decision.error };
      if (decision.closed || decision.approve !== true) return error(CONNECT_REJECTED);
      let refused;
      try {
        // A grant another document of the key wrote meanwhile is kept, with
        // its rules: a connect replaces them, so it goes only if the core
        // answers the site has none. The mirror can't say: a check that just
        // freed the lock may have had it forget the key.
        refused = await writeUnderKey(context, keyless, async (page) => {
          if (!(await confirmPermission(key))) await grantPermission(key, page);
        });
      } catch (err) {
        return { error: failure(err, 'Failed to save the connection') };
      }
      if (refused) return refused;
    }
    // Claimed before the core's answer, so the connection is told whatever
    // comes of the request: to this document if it gets a result.
    const arrival = claimConnection(key, mark);
    if (arrival) announceConnect(context, arrival);
    return executeFor(context, null, 'swarm_requestAccess', {}, key);
  }

  /**
   * The effect's guard (`meta.page.effect`): after the method's last wait,
   * the name again, then, for a request a rule answered (`rule`, the rule's
   * type), custody and the rule itself, and the document's key, and the
   * effect in the same run.
   */
  async function guardEffect(context, nameCheck, rule, run) {
    const { requester } = context;
    if (!(await context.nameHolds(nameCheck))) return { refused: error(NO_ADDRESS).error };
    if (rule && custody(requester.guest)) return { refused: error(AGENT_CUSTODY).error };
    if (rule && getAutoApprove(requester.key, rule) !== true) return { refused: error(RULE_OFF).error };
    if (!context.holdsKey()) return { refused: error(NO_ADDRESS).error };
    return { value: await run() };
  }

  /**
   * What an effect that has happened leaves held under the key (an
   * upload's tag owner, `meta.page.afterEffect`): written only while the
   * name still answers, in the same run as the check that the document
   * holds its key. Resolves whether it was written.
   */
  async function afterEffect(context, write) {
    if (!(await context.nameHolds({}))) return false;
    if (!context.holdsKey()) return false;
    write();
    return true;
  }

  // A write the node refused because publishing isn't set up: the setup
  // screen, in the requesting window, while the document is still there.
  function routeSetupFailure(context, out) {
    const reason = out?.error?.data?.reason;
    if (!SETUP_ROUTED.has(context.method) || out?.error?.code !== 4900 || !SETUP_REASONS.has(reason)) return;
    if (!context.isCurrent()) return;
    try {
      routeToSetup(context.requester, reason);
    } catch {
      // The page has its answer either way.
    }
  }

  async function messaging(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    // A malformed `history`, or a PSS mailbox on a node without one, is
    // refused before the manifest check and any prompt, so it can't leave a
    // grant behind (#1157); the service refuses both too. Only a valid kind
    // is refused for `history`, since the service checks `kind` first. A
    // node still starting may turn out to have the mailbox: the request goes
    // on, and the service decides once it has settled.
    if (method === 'swarm_subscribe' && params && typeof params === 'object') {
      const { kind, history } = params;
      if (
        (kind === 'pss' || kind === 'gsoc') &&
        history !== undefined &&
        typeof history !== 'boolean'
      ) {
        return error(HISTORY_NOT_BOOLEAN);
      }
      if (kind === 'pss' && history === true && !pssHistoryPossible())
        return error(HISTORY_UNAVAILABLE);
    }
    const keyless = { keyless: error(NO_ADDRESS) };
    // A send that went out after a passing check answers as sent, even if
    // the name moves afterwards: the message is on the network for the
    // request the user approved. What reveals or binds the key's authority
    // (the messaging identity, a subscription) answers keyless then.
    const isSend = SEND_METHODS.has(method);
    const nameCheck = isSend ? {} : keyless;
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const manifest = await manifestFresh(context, nameCheck, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, nameCheck);
    if (grant.refused) return grant.refused;
    if (!grant.record) return error(NOT_CONNECTED);
    // The tier from the same record as the connection.
    const granted = Boolean(grant.record.messaging);
    // A standing rule is chosen only outside Agent custody, read live now.
    // A request that goes to its prompt keeps it, whatever custody does
    // next; one the rule answers reads custody again just before its send.
    const ruled = isSend && granted && getAutoApprove(key, 'messaging') === true && !custody(requester.guest);
    if (!granted) {
      const decision = await context.prompt({
        kind: 'swarm.messaging',
        view: messagingView(method, params, true),
        choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
      });
      if (decision.error) return { error: decision.error };
      if (decision.closed || decision.approve !== true) return error(USER_REJECTED);
      let refused;
      try {
        refused = await writeUnderKey(context, nameCheck, (page) => grantMessaging(key, page));
      } catch (err) {
        return { error: failure(err, 'Failed to save messaging access') };
      }
      if (refused) return refused;
    } else if (isSend && !ruled) {
      const decision = await context.prompt({
        kind: 'swarm.messaging',
        view: messagingView(method, params, false),
        // "Always allow", the send prompt's one choice.
        choices: alwaysAllowChoice,
      });
      if (decision.error) return { error: decision.error };
      if (decision.closed || decision.approve !== true) return error(USER_REJECTED);
      if (decision.choices.alwaysAllow) {
        let refused;
        try {
          refused = await writeUnderKey(context, nameCheck, (page) => setAutoApprove(key, 'messaging', true, page));
        } catch (err) {
          return { error: failure(err, 'Failed to save the messaging rule') };
        }
        if (refused) return refused;
      }
    }
    // The site's last use, as the chrome marked it before each call.
    try {
      const refused = await writeUnderKey(context, nameCheck, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    const document = documentKeyOf(requester);
    const page = { document, effect: (run) => guardEffect(context, nameCheck, ruled ? 'messaging' : null, run) };
    if (method === 'swarm_subscribe') {
      armDocument(context);
      page.deliverTo = (data) => context.sendEvent(requester, 'message', data);
    }
    const out = await executeFor(context, isSend ? (ruled ? 'auto' : 'user') : null, method, params, key, { page });
    routeSetupFailure(context, out);
    if (out.error || isSend) return out;
    // After the method's wait: what reveals or binds the key goes out only
    // while the name still answers.
    if (!(await context.nameHolds(keyless)) || !context.holdsKey()) {
      if (method === 'swarm_subscribe' && typeof out.result?.subscriptionId === 'string') {
        endDocumentSubscription(document, out.result.subscriptionId);
      }
      return error(NO_ADDRESS);
    }
    return out;
  }

  // key -> the tail of its ACT consents: one prompt at a time per key.
  const actConsents = new Map();

  /**
   * `swarm_openAct` (#1187): the manifest, the connection, main's own check
   * of the request, then the site's grant for that publisher or main's
   * prompt, and the content only while the name still answers.
   */
  async function act(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    // What it opens is the user's: keyless once the name moves.
    const keyless = { keyless: error(NO_ADDRESS) };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const manifest = await manifestFresh(context, keyless, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, keyless);
    if (grant.refused) return grant.refused;
    if (!grant.record) return error(NOT_CONNECTED);
    const previous = actConsents.get(key) || Promise.resolve();
    let release;
    const tail = previous.then(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    actConsents.set(key, tail);
    let ruled;
    let publisher;
    try {
      await previous;
      // The site's grant now, after the queue's wait: the mirror's record,
      // or, for an uncertain miss (a switch's revoke hiding it), the core's
      // under the site's lock, the name checked again. Whether the
      // publisher is allowed comes from that record, never from a mirror
      // emptied for a moment.
      const current = await observeGrant(context, keyless);
      if (current.refused) return current.refused;
      if (!current.record) return error(NOT_CONNECTED);
      // Main's own check, before any prompt: a request main would refuse
      // gets main's -32602.
      const described = describeActRequest(key, params, current.record);
      if (!described.valid) {
        return {
          error: {
            code: -32602,
            message: described.message,
            data: { reason: described.reason, ...(described.option && { option: described.option }) },
          },
        };
      }
      publisher = described.publicKey;
      // The grant answers only outside Agent custody, read live now; the
      // core reads both again before the node opens the share.
      ruled = described.granted && !custody(requester.guest);
      if (!ruled) {
        // A rejection carries the box too: unticked, it removes the grant.
        const decision = await context.prompt({
          kind: 'swarm.act',
          view: actView(described),
          choices: actChoice,
          rejectChoices: actChoice,
        });
        if (decision.error) return { error: decision.error };
        const approved = !decision.closed && decision.approve === true;
        const keep = decision.choices?.alwaysAllow;
        // A rejection never turns the grant on; unticking still removes it.
        // A grant on a site disconnected meanwhile answers false (main's
        // `notConnected()`); a grant gone before the untick, the connection's
        // with it, is what the box asked for.
        const change =
          keep === true && !described.granted && approved
            ? (page) => grantActPublisher(key, described.publicKey, page)
            : keep === false && described.granted
              ? async (page) => {
                  await revokeActPublisher(key, described.publicKey, page);
                }
              : null;
        if (change) {
          let refused = null;
          try {
            refused = await writeUnderKey(context, keyless, change);
          } catch (err) {
            if (approved) return { error: failure(err, 'Failed to save the ACT rule') };
          }
          if (refused) return refused;
        }
        if (!approved) return error(USER_REJECTED);
      }
    } finally {
      release?.();
      if (actConsents.get(key) === tail) actConsents.delete(key);
    }
    // The site's last use, as the chrome marked it before each call.
    try {
      const refused = await writeUnderKey(context, keyless, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    // The read's guard (`meta.page.effect`), after the request's last wait:
    // the name, the site's connection, then, for a request the grant
    // answered, Agent custody and that grant, read live, then the document's
    // key, and the read in the same run. A prompt's request is the user's
    // one answer: no custody, no grant, but no read for a site disconnected
    // since.
    const effect = async (run) => {
      if (!(await context.nameHolds(keyless))) return { refused: error(NO_ADDRESS).error };
      if (!getPermission(key)) return { refused: error(NO_LONGER_CONNECTED).error };
      if (ruled && custody(requester.guest)) return { refused: error(AGENT_CUSTODY).error };
      if (ruled && hasActGrant(key, publisher) !== true) return { refused: error(ACT_NOT_GRANTED).error };
      if (!context.holdsKey()) return { refused: error(NO_ADDRESS).error };
      return { value: await run() };
    };
    // The connection, read live as the request leaves for the core, in the
    // same run: where main reads it after its prompt (executeSwarmMethod's
    // `notConnected()`, before handleOpenAct). The core's read takes the
    // user's answer as the consent and reads no connection for it, so a
    // site disconnected while the prompt waited is refused here.
    if (!getPermission(key)) return error(NO_LONGER_CONNECTED);
    const out = await executeFor(context, ruled ? 'auto' : 'user', method, params, key, {
      page: { document: documentKeyOf(requester), effect, signal: context.signal },
    });
    if (out.error) return out;
    // After the node's wait: what the share holds goes out only while the
    // name still answers.
    if (!(await context.nameHolds(keyless)) || !context.holdsKey()) return error(NO_ADDRESS);
    return out;
  }

  /**
   * An upload (PRQ-7c): the manifest, the connection, then the site's
   * publish rule or main's prompt, and the upload under the effect's guard.
   */
  async function publish(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    // An upload that went out after a passing check answers with its
    // reference, even if the name moves afterwards: the content is on the
    // network for the request the user approved, and its reference is
    // public. Every refusal before it answers keyless.
    const nameCheck = {};
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const manifest = await manifestFresh(context, nameCheck, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, nameCheck);
    if (grant.refused) return grant.refused;
    const permission = grant.record;
    if (!permission) return error(NOT_CONNECTED);
    // A standing rule is chosen only outside Agent custody, read live now.
    // A request that goes to its prompt keeps it, whatever custody does
    // next; one the rule answers reads custody again just before its upload.
    const ruled = permission.autoApprove?.publish === true && !custody(requester.guest);
    if (!ruled) {
      const decision = await context.prompt({
        kind: 'swarm.publish',
        view: publishView(method, params),
        // "Always allow", the publish prompt's one choice.
        choices: alwaysAllowChoice,
      });
      if (decision.error) return { error: decision.error };
      if (decision.closed || decision.approve !== true) return error(PUBLISH_REJECTED);
      if (decision.choices.alwaysAllow) {
        let refused;
        try {
          refused = await writeUnderKey(context, nameCheck, (page) => setAutoApprove(key, 'publish', true, page));
        } catch (err) {
          return { error: failure(err, 'Failed to save the publish rule') };
        }
        if (refused) return refused;
      }
    }
    // The site's last use, as the chrome marked it before each call.
    try {
      const refused = await writeUnderKey(context, nameCheck, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    const out = await executeFor(context, ruled ? 'auto' : 'user', method, params, key, {
      page: {
        document: documentKeyOf(requester),
        effect: (run) => guardEffect(context, nameCheck, ruled ? 'publish' : null, run),
        afterEffect: (write) => afterEffect(context, write),
        copied: (label) => context.copied(label),
        // Aborted once main answers the request (its deadline, its document
        // gone): the upload stops, and its charge and turn go.
        signal: context.signal,
      },
    });
    routeSetupFailure(context, out);
    return out;
  }

  /**
   * `swarm_getUploadStatus` (PRQ-7c): a tag's progress, for the site that
   * owns the tag. The tag's owner is held under the key, so the name is
   * resolved before the read and again before the answer goes out.
   */
  async function uploadStatus(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    const keyless = { keyless: error(NO_ADDRESS) };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const manifest = await manifestFresh(context, keyless, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, keyless);
    if (grant.refused) return grant.refused;
    if (!grant.record) return error(NOT_CONNECTED);
    try {
      const refused = await writeUnderKey(context, keyless, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    // From here to the read of the tag's owner, one run.
    if (!context.holdsKey()) return error(NO_ADDRESS);
    const out = await executeFor(context, null, method, params, key);
    if (!(await context.nameHolds(keyless)) || !context.holdsKey()) return error(NO_ADDRESS);
    return out;
  }

  /**
   * The storage extension (#1416): the manifest, the connection, then the
   * storage grant or main's grant prompt; for an add, the core's
   * description and the add's prompt, or the site's rule for a re-add; for
   * a sign-in, its prompt or the rule; and the answer only while the name
   * still answers.
   */
  async function storage(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    // The node wallet's address, the site's batches and a sign-in for its
    // origin are the user's: keyless once the name moves.
    const keyless = { keyless: error(NO_ADDRESS) };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    // Invalid params (`storageParamsRefusal`, the core's own checks) are
    // answered as the core answers them, before any sheet, prompt or write:
    // the connection first, resolved where the mirror is unsure (a record
    // hidden while a write is out), so a site that isn't connected keeps
    // main's not_connected; then, for a connected one, the core's refusal.
    // No manifest sheet is shown for such a call: its consent could grant
    // the connection, storage and its rule (Allow all) for a request that
    // can't run. Read again before each write below, after each wait: a
    // sign-in's expiry can pass while a prompt is open.
    const refusedParams = () => storageParamsRefusal(method, params, key);
    const invalid = refusedParams();
    if (invalid) {
      const connected = await observeGrant(context, keyless);
      if (connected.refused) return connected.refused;
      if (!connected.record) return error(NOT_CONNECTED);
      return { error: invalid };
    }
    // An add's params are the core's own to judge too (add_batch.rs
    // `add_params`, `validate_relay`), and some only it can: a relay host
    // whose IDNA reading the core refuses (its bidi rules) where WHATWG's URL
    // takes it. So a site holding storage access has its add described
    // first, before the sheet and anything written, and the core's refusal
    // is the answer. The core describes an add only for a site with storage
    // access (`Describe::start`: `storage_not_granted`): for any other, the
    // add is described after its grant, and a grant this request made is
    // taken back if the core then refuses the params (below; a freedom-core
    // follow-up lets the core judge them first).
    let storageAtStart = false;
    let firstBatch = null;
    if (method === 'swarm_addBatch') {
      const start = await observeGrant(context, keyless);
      if (start.refused) return start.refused;
      storageAtStart = Boolean(start.record?.storage?.grantedAt);
      if (storageAtStart) {
        let described;
        try {
          described = await describeAddBatch(params, key, { context });
        } catch (err) {
          return { error: failure(err, 'Could not read the batch') };
        }
        if (described?.error) return { error: described.error };
        firstBatch = storageBatch(described?.result);
        if (!firstBatch) return { error: { code: INTERNAL_ERROR_CODE, message: 'Could not read the batch' } };
        if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
      }
    }
    const manifest = await manifestFresh(context, keyless, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, keyless);
    if (grant.refused) return grant.refused;
    if (!grant.record) return error(NOT_CONNECTED);
    // Again after the sheet's wait, before the grant's prompt.
    const staleBeforePrompt = refusedParams();
    if (staleBeforePrompt) return { error: staleBeforePrompt };
    const perCall = STORAGE_PER_CALL.has(method);
    // A grant held before this request is the only one a rule may answer
    // under, as main's renderer had it: a fresh grant always asks, and the
    // grant's prompt grants access alone.
    const heldBefore = Boolean(grant.record.storage?.grantedAt);
    if (!heldBefore) {
      const decision = await context.prompt({
        kind: 'swarm.storage',
        view: storageView(method, true),
        choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
      });
      if (decision.error) return { error: decision.error };
      if (decision.closed || decision.approve !== true) return error(USER_REJECTED);
      let refused;
      try {
        refused = await writeUnderKey(context, keyless, (page, beforeWrite) => grantStorage(key, page, beforeWrite), refusedParams);
      } catch (err) {
        return { error: failure(err, 'Failed to save storage access') };
      }
      if (refused) return refused;
    }
    let ruled = false;
    if (perCall) {
      let batch = null;
      if (method === 'swarm_addBatch' && firstBatch && heldBefore && !manifest.sheet) {
        // Described first, and nothing waited since: that reading is the
        // prompt's.
        batch = firstBatch;
      } else if (method === 'swarm_addBatch') {
        // The core's own reading of the batch and its claim check, before
        // any per-call prompt: a request it refuses gets its error and no
        // prompt, and the prompt shows the reading, never the page's text
        // but the relay's host.
        let described;
        try {
          described = await describeAddBatch(params, key, { context });
        } catch (err) {
          return { error: failure(err, 'Could not read the batch') };
        }
        if (described?.error) {
          // Params only the core could judge, refused after this request
          // gave the site storage access (its prompt, or its sheet's Allow
          // all): that access goes again.
          if (!storageAtStart && paramsRefusal(described.error)) {
            try {
              await writeUnderKey(context, keyless, (page) => takeBackStorage(key, page));
            } catch (err) {
              console.warn('[Swarm] a storage grant made for an add the core refused could not be taken back:', err?.message || err);
            }
          }
          return { error: described.error };
        }
        batch = storageBatch(described?.result);
        if (!batch) return { error: { code: INTERNAL_ERROR_CODE, message: 'Could not read the batch' } };
        if (!(await context.nameHolds(keyless))) return error(NO_ADDRESS);
      }
      // The rule answers a sign-in, and an add only of a batch this site
      // added before (a new relay, a retry): a first add always asks. Only
      // outside Agent custody, read live now; a request that goes to its
      // prompt keeps it, whatever custody does next.
      ruled =
        heldBefore &&
        (batch === null || batch.addedBefore === true) &&
        getAutoApprove(key, 'storage') === true &&
        !custody(requester.guest);
      // Read again after the grant's write and the description, right
      // before the request's own prompt or its rule's answer.
      const staleBeforeCall = refusedParams();
      if (staleBeforeCall) return { error: staleBeforeCall };
      if (!ruled) {
        const decision = await context.prompt({
          kind: 'swarm.storage',
          view: storageView(method, false, batch),
          // "Always allow", the prompt's one choice.
          choices: alwaysAllowChoice,
        });
        if (decision.error) return { error: decision.error };
        if (decision.closed || decision.approve !== true) return error(USER_REJECTED);
        if (decision.choices.alwaysAllow) {
          let refused;
          try {
            refused = await writeUnderKey(
              context,
              keyless,
              (page, beforeWrite) => setAutoApprove(key, 'storage', true, page, { beforeWrite }),
              refusedParams
            );
          } catch (err) {
            return { error: failure(err, 'Failed to save the storage rule') };
          }
          if (refused) return refused;
        }
      }
    }
    // The site's last use, as the chrome marked it before each call.
    try {
      const refused = await writeUnderKey(context, keyless, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    const page = { document: documentKeyOf(requester) };
    if (perCall) {
      // An add's claim and the node's adoption, and a sign-in's signature,
      // after the request's last wait: the name, custody and the rule for a
      // request the rule answered, and the document's key.
      page.effect = (run) => guardEffect(context, keyless, ruled ? 'storage' : null, run);
      page.signal = context.signal;
    }
    // An add and a sign-in always say how main approved them: the core
    // refuses either without it.
    const out = await executeFor(context, perCall ? (ruled ? 'auto' : 'user') : null, method, params, key, { page });
    if (out.error) return out;
    // After the core's wait: what it reveals goes out only while the name
    // still answers.
    if (!(await context.nameHolds(keyless)) || !context.holdsKey()) return error(NO_ADDRESS);
    return out;
  }

  async function vaultUnlocked() {
    try {
      return (await isVaultUnlocked()) === true;
    } catch {
      return false;
    }
  }

  /**
   * The vault unlocked on main's own prompt (`vault.unlock`, for `rule`'s
   * reason), when it is locked: the identity core signs with its keys and
   * a feed prompt shows their owners. Resolves null once unlocked, or the
   * request's refusal: cancelled, or the name moved meanwhile.
   */
  async function unlockFirst(context, nameCheck, rule) {
    if (await vaultUnlocked()) return null;
    const unlock = await context.prompt({
      kind: 'vault.unlock',
      view: { reason: rule },
      choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
    });
    if (unlock.error) return { error: unlock.error };
    if (unlock.closed || unlock.approve !== true) return error(UNLOCK_CANCELLED);
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    return null;
  }

  /**
   * Whether the site's `rule` covers its signer now, as the core reads it
   * (freedom-cored 0.49.0, freedom-core #753): the record read from the core
   * under the site's lock, after every change of it queued before (and so
   * after an unlock, a seed change or an identity change, which send no
   * change event), its flag on and `…SignerMatches` true. Anything else,
   * the core unreadable among it, asks. For an update or entry of an
   * existing feed, true says only that the active identity matches: the
   * write's own owner is checked by the core, whose refusal then asks.
   */
  async function ruleCovers(key, rule) {
    let record;
    try {
      record = await lockOrigin(key, () => confirmPermission(key));
    } catch {
      return false;
    }
    return record?.autoApprove?.[rule] === true && record[SIGNER_MATCHES[rule]] === true;
  }

  /**
   * A fixed feed's publisher (FIXED_PUBLISHER), as the feed prompt names
   * it, from the core's own reading of the identity the feed's writes sign
   * with (`getFeedSigningIdentity`, freedom-core #756; never the stored
   * owner `swarm_listFeeds` gives, which can name another key):
   * `{ identityId, owner, storedOwner }`, the identity found in `view`
   * (fresh identity state) as `publisher`, and `owner` lowercase, or null
   * where that identity can't sign (an Ethereum wallet identity, no key it
   * names, a vault that is locked or can't derive it). `storedOwner` is the
   * owner the feed's record names (freedom-cored 0.50.0, #744), lowercase,
   * or null where it names none: where both are there and differ, the core
   * refuses every write of the feed (`ownedElsewhere`). A publisher that
   * can't sign is shown so (`unavailable`). `{ identityId: null }` for no
   * such feed, or no feed name the core takes (`fixedFeedName`): the prompt
   * names no publisher. Never the active identity for want of one.
   */
  async function feedPublisher(key, method, params, view) {
    const none = { identityId: null, owner: null, storedOwner: null, publisher: null };
    const name = fixedFeedName(method, params);
    if (name === undefined) return none;
    let read = feedSigningIdentity(key, name);
    if (isThenable(read)) read = await read;
    if (!read || typeof read !== 'object' || typeof read.identityId !== 'string') return none;
    const address = (value) => (typeof value === 'string' && OWNER_ADDRESS.test(value) ? value.toLowerCase() : null);
    const owner = address(read.owner);
    const shown = view.identities.find((identity) => identity.id === read.identityId) ?? null;
    const publisher = shown && owner === null && !shown.unavailable ? { ...shown, unavailable: true } : shown;
    return { identityId: read.identityId, owner, storedOwner: address(read.storedOwner), publisher };
  }

  /**
   * What the core answers every write of a fixed feed whose record names
   * another owner than the key its writes sign with (freedom-cored 0.50.0,
   * freedom-core #744, deviation `feed-other-owner`; fc-swarm-provider's
   * feed_write.rs): no reader of the feed would find the update. Main gives
   * it in the core's words, without asking: no approval makes the write
   * go. The feed goes on once its wallet is back.
   */
  const feedOwnedElsewhere = (name) => ({
    error: {
      code: -32602,
      message: `This feed belongs to another wallet: ${name}`,
      data: { reason: 'feed_owner_changed' },
    },
  });

  // What a fixed feed's write answers when the feed isn't there: the core's
  // own words for each method (fc-swarm-provider's feed_write.rs).
  const feedMissing = (method, name) => ({
    error: {
      code: -32602,
      message: method === 'swarm_updateFeed' ? `Feed not found: ${name}` : `Feed not found: ${name}. Create it with createFeed first.`,
      data: { reason: 'feed_not_found' },
    },
  });
  // A user's write of a method the core holds to its approved owner, whose
  // owner the prompt couldn't show: never sent unpinned.
  const OWNER_UNCONFIRMED = Object.freeze({
    code: INTERNAL_ERROR_CODE,
    message: "Freedom couldn't confirm the publisher identity's owner, so nothing was written. Try the request again.",
  });

  // What a fixed feed's write answers when its publisher can't sign: the
  // core's own words for an Ethereum wallet identity (#89), else main's.
  const ETHEREUM_WALLET_UNAVAILABLE =
    "Ethereum wallet publisher identities aren't available. Choose another publisher identity.";
  const activeCannotPublish = (publisher) => ({
    error: {
      code: INTERNAL_ERROR_CODE,
      message: `This site's active identity can't publish, so nothing was written. To publish as ${publisher?.label || 'this feed\'s publisher'}, make it the site's identity in its permissions, or approve with "Always allow".`,
    },
  });

  const publisherCannotSign = (publisher) => ({
    error: {
      code: INTERNAL_ERROR_CODE,
      message:
        publisher?.mode === 'ethereum-wallet'
          ? ETHEREUM_WALLET_UNAVAILABLE
          : "This feed's publisher identity can't sign, so nothing was written. Choose another publisher identity.",
    },
  });

  /**
   * The identity the user picked on a feed prompt, made the site's active
   * one, and feed access granted, as the chrome's prompt did through
   * `swarm:set-feed-identity`: the Ant wallet's, the new app-scoped one on
   * exactly the key the prompt showed (it throws `identity_taken`, with
   * nothing written, if another identity took that key meanwhile), or one
   * the site already has. A stored identity of the removed mode is never
   * granted (#89). The feed store is the core's, so each op is a request
   * (feed-store.js `coreOps`): it returns a promise, each op sent once the
   * one before it has answered.
   */
  function grantFeedIdentity(key, picked, view, preview) {
    let chosen;
    if (picked === 'bee-wallet') chosen = ensureAntWalletIdentity(key);
    else if (picked === view.newIdentity.id) chosen = createIdentityAt(key, preview.siteKey.index);
    else chosen = activateIdentity(key, picked);
    return andThen(chosen, () =>
      andThen(assertFeedGrantable(key), () =>
        andThen(hasFeedGrant(key), (granted) => (granted !== true ? grantFeedAccess(key) : undefined))
      )
    );
  }

  /**
   * A fixed feed's feed access, approved once: granted where the site
   * doesn't hold it, its grantability checked first (#89); nothing asked
   * where it does, so a legacy active identity that can't sign doesn't
   * stand in the way of a feed whose own identity can.
   */
  /**
   * A fixed feed's write: feed access granted where the site lacks it. An
   * active identity that can't take it, an Ethereum wallet identity the
   * store kept (#89), which the core refuses with its own text, ends the
   * write with the publisher's ways forward (ACTIVE_CANNOT_PUBLISH), rather
   * than the core's "choose another publisher identity" the fixed prompt has
   * no choice for; unless the publisher was just made active (`switched`).
   */
  async function grantFeedAccessIfMissing(key, switched) {
    let granted = hasFeedGrant(key);
    if (isThenable(granted)) granted = await granted;
    if (granted === true) return;
    try {
      const asserting = assertFeedGrantable(key);
      if (isThenable(asserting)) await asserting;
    } catch (err) {
      if (!switched && err?.message === ETHEREUM_WALLET_UNAVAILABLE) {
        throw Object.assign(new Error('active cannot publish'), { code: ACTIVE_CANNOT_PUBLISH });
      }
      throw err;
    }
    const granting = grantFeedAccess(key);
    if (isThenable(granting)) await granting;
  }

  // A prompt's choice that the site no longer matches: shown again.
  const SHOWN_CHANGED = 'shown_changed';
  // A fixed feed's choices that end the request with nothing sent: no such
  // feed, or a publisher that can't sign; and a pinned write whose owner the
  // prompt couldn't show.
  const FEED_MISSING = 'feed_missing';
  const CANNOT_SIGN = 'cannot_sign';
  const OWNER_UNSHOWN = 'owner_unshown';
  // A fixed feed approved once for a site without feed access, whose active
  // identity can't take it: the publisher's ways forward, nothing changed.
  const ACTIVE_CANNOT_PUBLISH = 'active_cannot_publish';
  // A fixed feed whose record came to name another owner than its signer's
  // under the lock (`ownedElsewhere`): the core's refusal, nothing changed.
  const OWNED_ELSEWHERE = 'owned_elsewhere';
  const shownChanged = (message) => Object.assign(new Error(message), { code: SHOWN_CHANGED });

  /**
   * The feed prompt for one write (`swarm.feed`), and the user's choices
   * made under the site's lock: the identity picked made active, feed
   * access granted, and with "always allow" the rule. A fixed feed's
   * publisher is the identity the core reads its writes sign with
   * (`feedPublisher`). Resolves `{ approved: { owner } }`
   * once approved and written (`owner`: the owner the user approved the
   * write's signer as, or null where none was shown), or the request's
   * refusal (`{ error }`).
   *
   * - The prompt waits outside the lock. Under the lock, the site is first
   *   confirmed connected by the core (a disconnect meanwhile writes
   *   nothing, and answers `not_connected`), then read again: the identity
   *   picked (or the fixed feed's publisher) must still have the owner the
   *   prompt showed, and a new identity's key must still be the next one
   *   with that owner. A choice the site no longer matches is asked again,
   *   unwritten, up to MAX_FEED_PROMPTS times (a key another tab took, a
   *   seed changed); past them the page hears another window changed it.
   * - A switch of the site's signer (another identity, or a new one) takes
   *   its feed rule off first, saved and confirmed (swarm-permissions.js
   *   `feedRuleOffFirst`), and each later error answer says so.
   * - A fixed feed's write signs with its own identity: its prompt changes
   *   no identity, and approved once it only grants feed access where the
   *   site lacks it. "Always allow" makes that publisher the site's active
   *   one, so the rule it binds covers the feed, but only where the prompt
   *   said so (the publisher shown as not active): a switch it didn't show
   *   is asked again.
   * - "Always allow" sends the grant, which binds the rule to the active
   *   signer, unless the core confirms the rule covers it already
   *   (`signerActive`: the write's identity is the active one by then).
   * - The vault locked under it: a rule's grant refused `rule_signer_locked`
   *   (nothing written), or an identity read or op the lock failed, unlocks
   *   on main's prompt (none if another window unlocked it meanwhile), then
   *   the choice is checked against the site again and tried once more. No
   *   other failure is tried again.
   * - A fixed feed whose record names another owner than the key its writes
   *   sign with (`ownedElsewhere`, freedom-cored 0.50.0) is refused in the
   *   core's words (`feedOwnedElsewhere`), with no prompt and nothing
   *   changed: read before the prompt, once the vault is unlocked (a locked
   *   one reads no owner), and again under the lock after it.
   */
  async function promptForWrite(context, { method, promptParams, nameCheck, rule }) {
    const key = context.requester.key;
    const fixed = FIXED_PUBLISHER.has(method);
    const feedNamed = fixed ? fixedFeedName(method, promptParams) : undefined;
    // A write the core refuses before it looks the feed up gets that refusal.
    const lookedUp = fixed && !refusedBeforeLookup(method, promptParams);
    let ruleTurnedOff = false;
    const noted = (answer) =>
      ruleTurnedOff && answer?.error
        ? { ...answer, error: { ...answer.error, message: `${answer.error.message} Feed auto-approve was turned off.` } }
        : answer;
    for (let shown = 1; ; shown += 1) {
      const locked = await unlockFirst(context, nameCheck, rule);
      if (locked) return noted(locked);
      let view;
      let preview;
      // A fixed feed's signing identity as the core reads it (`feedPublisher`),
      // and whether it and the identities were read again to agree.
      let feedSigner = null;
      let rereadSigner = false;
      for (let relocked = false; ; relocked = true) {
        try {
          preview = await previewIdentity(key);
          view = feedView(method, promptParams, await identityState(key), preview);
          if (fixed) {
            feedSigner = await feedPublisher(key, method, promptParams, view);
            view.publisher = feedSigner.publisher;
            // A locked vault reads no owner: unlocked, then read again.
            if (!relocked && feedSigner.identityId !== null && feedSigner.owner === null && !(await vaultUnlocked())) {
              const unlocked = await unlockFirst(context, nameCheck, rule);
              if (unlocked) return noted(unlocked);
              continue;
            }
            // Another wallet's feed: refused, never asked.
            if (lookedUp && ownedElsewhere(feedSigner)) return noted(feedOwnedElsewhere(feedNamed));
            // A publisher that can sign is shown as a row of the site's
            // identities with that very owner, or nothing is asked: the two
            // reads read again together, once, then refused.
            if (feedSigner.owner !== null && !sameOwner(feedSigner.publisher?.owner ?? null, feedSigner.owner)) {
              if (!rereadSigner) {
                rereadSigner = true;
                continue;
              }
              return noted(error(PUBLISHER_UNCONFIRMED));
            }
          }
          break;
        } catch (err) {
          // The vault locked again while the prompt's identities were read.
          if (!relocked && lockFailure(err)) {
            const unlocked = await unlockFirst(context, nameCheck, rule);
            if (unlocked) return noted(unlocked);
            continue;
          }
          return noted({ error: failure(err, 'Failed to load publisher identities') });
        }
      }
      if (!(await context.nameHolds(nameCheck))) return noted(error(NO_ADDRESS));
      const decision = await context.prompt({ kind: 'swarm.feed', view, choices: feedChoices(view) });
      if (decision.error) return noted({ error: decision.error });
      if (decision.closed || decision.approve !== true) return noted(error(FEED_REJECTED));
      const { identity: picked, alwaysAllow } = decision.choices;
      // The identity the write signs with once the choices are made, as the
      // prompt showed it: the one picked, or the fixed feed's publisher.
      const signer = fixed
        ? view.publisher
        : [...view.identities, view.newIdentity].find((identity) => identity.id === picked);
      // The fixed feed's signing identity as the prompt showed it, read
      // again under the lock: another identity or owner since is asked again,
      // and another wallet's feed by now is refused, with nothing changed.
      const sameFeedSigner = async () => {
        const now = await feedPublisher(key, method, promptParams, view);
        if (lookedUp && ownedElsewhere(now)) throw Object.assign(new Error('feed owned elsewhere'), { code: OWNED_ELSEWHERE });
        return now.identityId === feedSigner.identityId && sameOwner(now.owner, feedSigner.owner);
      };
      // Whether the prompt said "Always allow" makes the publisher active.
      const switchShown = fixed && view.publisher !== null && view.publisher.id !== view.activeIdentityId;
      let identitiesDone = false;
      let retried = false;
      for (;;) {
        let refused;
        try {
          refused = await writeUnderKey(context, nameCheck, async (page) => {
            // Still connected, as the core holds it: a site disconnected
            // meanwhile gets no identity or access change.
            if (!(await confirmPermission(key))) return false;
            const live = await identityState(key);
            const liveOf = (id) =>
              (Array.isArray(live?.identities) ? live.identities : []).find((identity) => String(identity?.id) === id);
            if (identitiesDone) {
              // Tried again after an unlock: the signer the steps left active.
              if (fixed ? !(await sameFeedSigner()) : signer && !sameOwner(liveOf(signer.id)?.owner, signer.owner)) {
                throw shownChanged("This site's publisher identity changed meanwhile");
              }
              if (signer && alwaysAllow && live?.activeIdentityId !== signer.id) {
                throw shownChanged("This site's publisher identity changed meanwhile");
              }
            } else if (fixed) {
              if (!(await sameFeedSigner())) throw shownChanged("This feed's publisher identity changed meanwhile");
              // Still no such feed: the core's own refusal, nothing sent. A
              // write the core refuses before it looks gets its refusal.
              if (feedSigner.identityId === null && lookedUp) throw Object.assign(new Error('no feed'), { code: FEED_MISSING });
              // A publisher that can't sign: nothing approved once can write
              // the feed, so nothing is sent. Locked, it is unlocked first.
              if (lookedUp && feedSigner.identityId !== null && feedSigner.owner === null) {
                if (!(await vaultUnlocked())) throw Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
                throw Object.assign(new Error('cannot sign'), { code: CANNOT_SIGN });
              }
              const switches = alwaysAllow && live?.activeIdentityId !== signer.id;
              // A switch the prompt didn't show: asked again.
              if (switches && !switchShown) throw shownChanged("This site's publisher identity changed meanwhile");
              if (switches) {
                if (await feedRuleOffFirst(key, page)) ruleTurnedOff = true;
                const activating = signer.id === 'bee-wallet' ? ensureAntWalletIdentity(key) : activateIdentity(key, signer.id);
                if (isThenable(activating)) await activating;
              }
              await grantFeedAccessIfMissing(key, switches);
              identitiesDone = true;
            } else {
              let switchesSigner = picked !== live?.activeIdentityId;
              if (picked === view.newIdentity.id) {
                const next = await previewIdentity(key);
                if (next?.id !== view.newIdentity.id) {
                  throw Object.assign(new Error('That identity was just made by another request'), { code: 'identity_taken' });
                }
                if (!sameOwner(typeof next?.owner === 'string' ? next.owner : null, signer.owner)) {
                  throw shownChanged("This site's next identity changed meanwhile");
                }
                switchesSigner = true;
              } else if (!liveOf(picked) || !sameOwner(liveOf(picked).owner, signer.owner)) {
                throw shownChanged("This site's publisher identity changed meanwhile");
              }
              // A write the core holds to its approved owner goes only with
              // one the prompt showed.
              if (APPROVED_OWNER_METHODS.has(method) && typeof signer?.owner !== 'string') {
                throw Object.assign(new Error('no owner'), { code: OWNER_UNSHOWN });
              }
              // Another identity than the active one, or a new one, changes
              // the signer: its feed rule goes off first, saved and
              // confirmed. A rule the core can't confirm off refuses it.
              if (switchesSigner && (await feedRuleOffFirst(key, page))) ruleTurnedOff = true;
              const granting = grantFeedIdentity(key, picked, view, preview);
              if (isThenable(granting)) await granting;
              identitiesDone = true;
            }
            if (alwaysAllow) return setAutoApprove(key, rule, true, page, { signerActive: true });
            return true;
          });
        } catch (err) {
          if (err?.code === 'identity_taken' || err?.code === SHOWN_CHANGED) {
            if (shown < MAX_FEED_PROMPTS) break;
            return noted(error(IDENTITY_CHANGED_ELSEWHERE));
          }
          if (err?.code === FEED_MISSING) return noted(feedMissing(method, feedNamed));
          if (err?.code === OWNED_ELSEWHERE) return noted(feedOwnedElsewhere(feedNamed));
          if (err?.code === CANNOT_SIGN) return noted(publisherCannotSign(view.publisher));
          if (err?.code === ACTIVE_CANNOT_PUBLISH) return noted(activeCannotPublish(view.publisher));
          if (err?.code === OWNER_UNSHOWN) return noted(error(OWNER_UNCONFIRMED));
          if (!retried && lockFailure(err)) {
            retried = true;
            const unlocked = await unlockFirst(context, nameCheck, rule);
            if (unlocked) return noted(unlocked);
            continue;
          }
          return noted({ error: failure(err, 'Failed to set feed identity') });
        }
        if (refused) return noted(refused);
        // The owner the accepted prompt showed: the publisher's row, which
        // the core's reading matched, or the identity picked.
        const owner = typeof signer?.owner === 'string' ? signer.owner.toLowerCase() : null;
        return { approved: { owner } };
      }
    }
  }

  /**
   * Feeds and signing (PRQ-7d): the manifest, the connection, the vault,
   * then the site's rule or main's feed prompt, and the write under the
   * effect's guard, in the services.
   *
   * The rule answers only for the signer it was turned on for (freedom-cored
   * 0.49.0, freedom-core #753): the core's reading of the site's record says
   * whether it covers the site's active signer (`ruleCovers`), and the core
   * checks each write's own owner again. A write the rule answered that the
   * core refuses `not_auto_approved` (`ruleRefusal`) becomes this write's
   * ordinary prompt, the identities read afresh and a fixed feed's publisher
   * named, and on the user's approval it is sent once more, as `user`. It is
   * never sent again without the user.
   *
   * A write the user approved carries the owner the prompt showed
   * (freedom-core #756). One the core refuses `signer_changed`, signing as
   * another owner by then, is asked once more from the site as it is and
   * sent once more; a second such refusal tells the page another window
   * changed the identity.
   */
  async function feed(context) {
    const { requester, method, params } = context;
    const key = requester.key;
    if (!key) return error(NO_ADDRESS);
    const rule = FEED_RULES[method];
    // A write that went out after a passing check answers as written, even
    // if the name moves afterwards, as an upload does. The signing identity
    // discloses the site's owner, and the encryption key's answers the
    // site's own key, so they answer keyless then.
    const discloses = DISCLOSING.has(method);
    const keyless = { keyless: error(NO_ADDRESS) };
    const nameCheck = discloses ? keyless : {};
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const manifest = await manifestFresh(context, nameCheck, false);
    if (manifest.error) return { error: manifest.error };
    if (!(await context.nameHolds(nameCheck))) return error(NO_ADDRESS);
    const grant = await observeGrant(context, nameCheck);
    if (grant.refused) return grant.refused;
    if (!grant.record) return error(NOT_CONNECTED);
    // A shared-secrets request main would refuse gets its -32602 and no
    // prompt: the user is never asked to approve one that can't succeed.
    let promptParams = params;
    if (method === 'swarm_deriveSharedSecrets') {
      const checked = require('../swarm/shared-secrets-request').validateSharedSecretsRequest(
        params
      );
      if (!checked.ok) {
        return {
          error: {
            code: -32602,
            message: checked.message,
            data: { reason: checked.reason, ...checked.data },
          },
        };
      }
      promptParams = { publicKeys: checked.value.publicKeys };
    }
    // A standing rule is chosen only for a site with feed access and outside
    // Agent custody, read live now. A request that goes to its prompt keeps
    // it, whatever custody does next; one the rule answers reads custody
    // again just before its write.
    let feedGranted = hasFeedGrant(key);
    if (isThenable(feedGranted)) feedGranted = await feedGranted;
    const candidate = feedGranted === true && getAutoApprove(key, rule) === true && !custody(requester.guest);
    // The identity core signs with the vault's keys, and the prompt shows
    // their owners: a locked vault is unlocked first, on main's own prompt.
    const locked = await unlockFirst(context, nameCheck, rule);
    if (locked) return locked;
    // After the unlock: whether the rule covers the site's signer is read
    // from the core now.
    const ruled = candidate && (await ruleCovers(key, rule)) && !custody(requester.guest);
    const ask = () => promptForWrite(context, { method, promptParams, nameCheck, rule });
    let approved = null;
    if (!ruled) {
      const answer = await ask();
      if (answer.error) return answer;
      approved = answer.approved;
    }
    // The site's last use, as the chrome marked it before each call.
    try {
      const refused = await writeUnderKey(context, nameCheck, (page) => updateLastUsed(key, page));
      if (refused) return refused;
    } catch {
      // The request stands; the timestamp didn't change.
    }
    // A write the user approved carries the owner the prompt showed for its
    // signer (`approvedOwner`, freedom-core #756), where it showed one, for
    // the methods the core holds to it: the core refuses another owner,
    // `signer_changed`, before any signature.
    const send = (approval, owner = null) =>
      execute(
        method,
        params,
        key,
        {
          page: {
            document: documentKeyOf(requester),
            effect: (run) => guardEffect(context, nameCheck, approval === 'auto' ? rule : null, run),
            afterEffect: (write) => afterEffect(context, write),
            copied: (label) => context.copied(label),
            // Aborted once main answers the request: the write's node calls stop.
            signal: context.signal,
          },
        },
        {
          context,
          approval,
          ...(approval === 'user' && APPROVED_OWNER_METHODS.has(method) && typeof owner === 'string' ? { approvedOwner: owner } : {}),
        }
      );
    // Before a prompt that follows the core's refusal: the site's record read
    // again under its lock, and a site disconnected meanwhile gets the
    // connection's refusal and no prompt.
    const stillConnected = async () => {
      let record;
      try {
        record = await lockOrigin(key, () => confirmPermission(key));
      } catch {
        return error(GRANTS_UNAVAILABLE);
      }
      return record ? null : error(NO_LONGER_CONNECTED);
    };
    let out = await send(ruled ? 'auto' : 'user', approved?.owner);
    if (ruled && ruleRefusal(out)) {
      // The rule doesn't cover this write's key, or didn't when it came:
      // its context read afresh, this write's prompt, and once approved,
      // the write again as the user's.
      const gone = await stillConnected();
      if (gone) return gone;
      const answer = await ask();
      if (answer.error) return answer;
      approved = answer.approved;
      out = await send('user', approved.owner);
    }
    if (approved && signerChanged(out)) {
      // The owner the user approved isn't the one the write signs as now
      // (another window switched the identity, a seed changed): asked once
      // more, from the site as it is, and sent once more. Changed again,
      // the page hears so.
      const gone = await stillConnected();
      if (gone) return gone;
      const answer = await ask();
      if (answer.error) return answer;
      out = await send('user', answer.approved.owner);
      if (signerChanged(out)) return error(PUBLISHER_CHANGED_AGAIN);
    }
    routeSetupFailure(context, out);
    return out;
  }

  // Exempt, revocation only: one of the document's own subscriptions ends,
  // with no resolution, keyless or not.
  async function unsubscribe(context) {
    const { requester, params } = context;
    return executeFor(context, null, 'swarm_unsubscribe', params, requester.key || KEYLESS_BUCKET, {
      page: { document: documentKeyOf(requester) },
    });
  }

  // A request reads the site's grants once main has read them from the
  // running identity core (none before: core/grants.js), and is refused
  // while they can't be read.
  const serve = (answer) => async (context) => {
    if (!identityWalletEnabled()) return error(DISCONNECTED);
    if (!(await grantsLoaded())) return error(GRANTS_UNAVAILABLE);
    return answer(context);
  };
  // The reads no grant decides run without the grants: the permission-free
  // reads (a missing grant only puts them on the unconnected budget, never a
  // larger one), and the feed records' reads, which read the feed store,
  // not a grant. A failed load can't make them answer more than the core
  // holds, so it doesn't refuse them.
  const servePublic = (answer) => async (context) => {
    if (!identityWalletEnabled()) return error(DISCONNECTED);
    return answer(context);
  };

  const dispatchers = {};
  for (const method of SWARM_READ_METHODS) {
    const answer = PERMISSION_FREE.has(method) ? permissionFree : underKey;
    dispatchers[`swarm:${method}`] = (GRANT_FREE_READS.has(method) ? servePublic : serve)(answer);
  }
  dispatchers['swarm:swarm_requestAccess'] = serve(requestAccess);
  for (const method of SWARM_MESSAGING_METHODS) {
    dispatchers[`swarm:${method}`] = serve(method === 'swarm_unsubscribe' ? unsubscribe : messaging);
  }
  for (const method of SWARM_PUBLISH_METHODS) {
    dispatchers[`swarm:${method}`] = serve(UPLOAD_METHODS.has(method) ? publish : uploadStatus);
  }
  for (const method of SWARM_FEED_METHODS) dispatchers[`swarm:${method}`] = serve(feed);
  for (const method of SWARM_ACT_METHODS) dispatchers[`swarm:${method}`] = serve(act);
  for (const method of SWARM_STORAGE_METHODS) dispatchers[`swarm:${method}`] = serve(storage);
  return dispatchers;
}

/**
 * Swarm's `disconnect` from main (design 0011, "Events"): once for each
 * connection the core confirms gone (swarm-permissions.js `onDisconnected`),
 * told to every live document of its key, whichever route removed it: the
 * user's direct revoke, a manifest Disconnect (the banner's, Manage's) or a
 * check's prune. The last state the core confirmed stands while main's
 * mirror reads the key again, so a change event after a direct revoke tells
 * nothing more. A tier revoked alone leaves the site connected, and tells
 * nothing.
 *
 * @param {{ liveDocuments: Function, sendEvent: Function }} requests the
 *   page-requests instance.
 * @param {object} [deps] `onDisconnected`, the permission store's.
 */
function registerSwarmPageEvents(requests, deps = {}) {
  const permissions = () => require('../swarm/swarm-permissions');
  const onDisconnected = deps.onDisconnected || ((listener) => permissions().onDisconnected(listener));
  return onDisconnected((key) => {
    if (typeof key !== 'string' || !key) return;
    let docs;
    try {
      docs = requests.liveDocuments().filter((doc) => doc.key === key);
    } catch {
      return;
    }
    // In the key's order, queued at once: a `connect` whose delivery hasn't
    // started yet is superseded by it (`announceConnect`).
    requests.inGrantOrder(key, async () => {
      for (const doc of docs) await requests.sendEvent(doc, 'swarm', 'disconnect', { origin: key });
    });
  });
}

module.exports = {
  SWARM_READ_METHODS,
  SWARM_CONNECT_METHODS,
  SWARM_MESSAGING_METHODS,
  SWARM_PUBLISH_METHODS,
  SWARM_FEED_METHODS,
  SWARM_ACT_METHODS,
  SWARM_STORAGE_METHODS,
  SWARM_PAGE_METHODS,
  createSwarmDispatchers,
  registerSwarmPageEvents,
  storageParamsRefusal,
};

/**
 * The feed prompt's identities as the core gives them for a contract case,
 * modelled from the case alone: its feed store (the fixture), keys.json's
 * test keys (the vault's mnemonic) and the core's vault's main wallet. None
 * of it is read from the prompt main showed, so the contract can hold main's
 * view, and a fixed feed's publisher, to it (Codex's second look at the
 * 0.49.0 pin: an expected publisher taken from the received view moved with
 * it).
 *
 * The rules are fc-swarm-provider's, as the stores load a site's entry and
 * `getOriginIdentityStateWithOwners`
 * and `previewAppScopedIdentity` answer and page-swarm.js's `feedView` and
 * `identityView` show them:
 * - the site's stored identities, oldest first, then the Bee wallet's where
 *   the site doesn't store it (`stored: false`);
 * - each owner by its key: the Bee wallet's, a publisher key's at its index,
 *   the site's own key (#1155), or for an Ethereum wallet identity the
 *   vault's main wallet, named as it, where the case's vault holds it
 *   (`unavailable` either way);
 * - `shared` unless an app-scoped identity's key is the site's alone;
 * - the new identity: the site's next own key, labelled as the core labels
 *   it;
 * - the active identity, or the new one where none can sign;
 * - a fixed feed's publisher (`publisherOf`): the identity its writes sign
 *   with, its own while the site stores it, else the active one.
 *
 * `swarmIdentityModel(keysJson)` gives `{ viewOf, publisherOf }`, or null
 * without keys.json.
 */

const { sitePublisherAddress } = require('./site-publisher-keys');

const BEE_WALLET = 'bee-wallet';
const APP_SCOPED = 'app-scoped';
const ETHEREUM_WALLET = 'ethereum-wallet';
const FEED_RULES = Object.freeze({
  swarm_createFeed: 'feeds',
  swarm_updateFeed: 'feeds',
  swarm_writeFeedEntry: 'feeds',
  swarm_writeSingleOwnerChunk: 'signing',
  swarm_getSigningIdentity: 'signing',
  swarm_getEncryptionKey: 'signing',
  swarm_deriveSharedSecrets: 'signing',
});
const IDENTIFIER = /^[0-9a-fA-F]{64}$/;

// page-swarm.js's `feedName`.
function feedName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || value.includes('/')) return undefined;
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) < 32) return undefined;
  return value;
}

const isIndex = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const siteKeyOf = (identity) => {
  const key = identity?.siteKey;
  return key && typeof key === 'object' && typeof key.site === 'string' && key.site && isIndex(key.index) ? key : null;
};

function swarmIdentityModel(keysJson) {
  const vector = keysJson?.vectors?.find((v) => v.id === 'abandon-12');
  if (!vector) return null;
  const publishers = new Map(vector.publisherKeys.map((k) => [k.originIndex, k.address]));
  const sites = new Map();
  const siteAddress = (site, index) => {
    const at = `${site}\n${index}`;
    if (!sites.has(at)) sites.set(at, sitePublisherAddress(vector.mnemonic, site, index));
    return sites.get(at);
  };

  const storeOf = (kase) => {
    try {
      return JSON.parse(kase.feeds);
    } catch {
      return null;
    }
  };
  // A site's entry as the stores load it: one with no active identity it
  // stores, of a mode the store keeps, is dropped (the reference's
  // `sanitizeV2OriginEntry`).
  const STORED_MODES = new Set([BEE_WALLET, APP_SCOPED, ETHEREUM_WALLET]);
  const loaded = (entry) => {
    if (!entry || typeof entry !== 'object' || !entry.activeIdentityId) return null;
    if (!entry.identities || typeof entry.identities !== 'object' || Array.isArray(entry.identities)) return null;
    const active = entry.identities[entry.activeIdentityId];
    return active && STORED_MODES.has(active.mode) ? entry : null;
  };
  const entryOf = (kase) => loaded(storeOf(kase)?.origins?.[kase.origin]);

  // Whether another site's app-scoped identity holds `identity`'s key.
  function shared(kase, identity) {
    if (identity.mode !== APP_SCOPED) return true;
    const origins = storeOf(kase)?.origins ?? {};
    const own = siteKeyOf(identity);
    if (typeof identity.publisherKeyIndex !== 'number' && !own) return true;
    for (const [origin, raw] of Object.entries(origins)) {
      const entry = loaded(raw);
      if (origin === kase.origin || !entry) continue;
      for (const other of Object.values(entry.identities)) {
        if (other?.mode !== APP_SCOPED) continue;
        if (typeof identity.publisherKeyIndex === 'number') {
          if (other.publisherKeyIndex === identity.publisherKeyIndex) return true;
        } else if (typeof other.publisherKeyIndex !== 'number' && siteKeyOf(other)?.site === own.site && siteKeyOf(other)?.index === own.index) {
          return true;
        }
      }
    }
    return false;
  }

  // An identity as the prompt shows it, its owner from the test keys.
  function row(kase, identity, stored, mainWallet) {
    const out = { id: String(identity.id), mode: String(identity.mode), label: typeof identity.label === 'string' ? identity.label : '', owner: null };
    if (identity.mode === BEE_WALLET) out.owner = vector.beeWallet.address;
    else if (identity.mode === APP_SCOPED) {
      const key = siteKeyOf(identity);
      if (isIndex(identity.publisherKeyIndex)) out.owner = publishers.get(identity.publisherKeyIndex) ?? null;
      else if (key) out.owner = siteAddress(key.site, key.index);
    } else if (identity.mode === ETHEREUM_WALLET) {
      // The vault's account at its index, named as it: the core's vault
      // always holds its main wallet (`mainWallet`, index 0), the
      // reference's held none.
      if (identity.walletIndex === 0 && mainWallet) {
        out.label = 'Main Wallet';
        out.owner = mainWallet;
      } else if (!out.label) {
        out.label = 'Ethereum wallet';
      }
    }
    return {
      ...out,
      shared: shared(kase, identity),
      stored,
      unavailable: identity.mode === ETHEREUM_WALLET,
    };
  }

  /** The site's identities, as the prompt lists them. */
  function identitiesOf(kase, mainWallet) {
    const entry = entryOf(kase);
    const stored = Object.values(entry?.identities && typeof entry.identities === 'object' ? entry.identities : {})
      .filter((identity) => identity && typeof identity === 'object')
      .map((identity, order) => ({ identity, order }))
      .sort((a, b) => (Number(a.identity.createdAt) || 0) - (Number(b.identity.createdAt) || 0) || a.order - b.order)
      .map(({ identity }) => row(kase, identity, true, mainWallet));
    if (!stored.some((identity) => identity.id === BEE_WALLET)) {
      stored.push(row(kase, { id: BEE_WALLET, mode: BEE_WALLET, label: 'Bee wallet identity' }, false, mainWallet));
    }
    return stored;
  }

  /** The site's next own key, as the core previews it. */
  function newIdentityOf(kase) {
    const entry = entryOf(kase);
    const identities = Object.values(entry?.identities && typeof entry.identities === 'object' ? entry.identities : {});
    const index = identities.reduce((next, identity) => {
      const key = siteKeyOf(identity);
      return key ? Math.max(next, key.index + 1) : next;
    }, 0);
    let number = index + 1;
    while (identities.some((identity) => identity?.label === `App-scoped identity ${number}`)) number += 1;
    return {
      id: `app-scoped:site:${index}`,
      mode: APP_SCOPED,
      label: `App-scoped identity ${number}`,
      owner: siteAddress(kase.origin, index),
      shared: false,
      stored: false,
      unavailable: false,
    };
  }

  /**
   * The feed prompt main shows for `step` of `kase` (page-swarm.js
   * `feedView`), but for a fixed feed's `publisher` (`publisherOf`) and a
   * shared-secrets request's keys, which main's own check writes.
   */
  function viewOf(kase, step, params, mainWallet = null) {
    const view = { method: step.method, mode: FEED_RULES[step.method] };
    if (view.mode === 'feeds') {
      const name = feedName(step.method === 'swarm_updateFeed' ? params?.feedId : params?.name);
      if (name !== undefined) view.name = name;
    } else if (step.method === 'swarm_writeSingleOwnerChunk' && typeof params?.identifier === 'string' && IDENTIFIER.test(params.identifier)) {
      view.identifier = params.identifier;
    }
    view.identities = identitiesOf(kase, mainWallet);
    view.newIdentity = newIdentityOf(kase);
    const activeId = entryOf(kase)?.activeIdentityId ?? null;
    const active = view.identities.find((identity) => identity.id === activeId && !identity.unavailable);
    view.activeIdentityId = active ? active.id : view.newIdentity.id;
    return view;
  }

  /**
   * A fixed feed's publisher as the core resolves the identity its writes
   * sign with (fc-swarm-provider's `feed_identity`): the feed's own while
   * the site stores it, else the site's active one, as the prompt lists it;
   * null for no such feed (`feed` absent).
   */
  function publisherOf(kase, feed, mainWallet = null) {
    if (!feed) return null;
    const entry = entryOf(kase);
    const identities = identitiesOf(kase, mainWallet);
    const storedIds = new Set(Object.keys(entry?.identities && typeof entry.identities === 'object' ? entry.identities : {}));
    const id = storedIds.has(feed.identityId) ? feed.identityId : (entry?.activeIdentityId ?? null);
    return identities.find((identity) => identity.id === id) ?? null;
  }

  return { viewOf, publisherOf };
}

module.exports = { swarmIdentityModel };

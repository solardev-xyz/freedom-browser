// One-shot migration of legacy ENS / wallet config into the network-registry
// user layer (the network-config.json shape: { networks, endpointSources,
// removedSources }). Pure — all I/O is the caller's job (network-registry
// runs this once when network-config.json is absent).
//
// The production input is quorum-era settings.json. kolibri-branch dev
// settings (ensResolutionMethod / ensColibri*) are tolerated and mapped
// the same way. See research/wallet-colibri-integration.md "Migration".

// Legacy quorum-param defaults (the pre-rework settings-store DEFAULT_SETTINGS).
// A user who never tuned quorum has exactly these — no override is emitted.
const LEGACY_QUORUM_DEFAULTS = {
  k: 3,
  m: 2,
  timeoutMs: 5000,
  anchor: 'latest',
  anchorTtlMs: 30000,
};

function dropUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

// Resolved verification strategy for mainnet. kolibri-era ensResolutionMethod
// wins when present (developers who ran that branch); otherwise the quorum-era
// flags decide: a configured custom RPC means the user deliberately pointed at
// their own node ('direct'), everyone else upgrades to 'colibri' (quorum was
// the shipped default, never an explicit choice — see the doc's threat model).
function resolveMethod(settings) {
  if (settings.ensResolutionMethod) {
    return settings.ensResolutionMethod === 'custom-rpc'
      ? 'direct'
      : settings.ensResolutionMethod;
  }
  return settings.enableEnsCustomRpc === true ? 'direct' : 'colibri';
}

// A quorum override, but only when the user tuned at least one param off the
// legacy default — otherwise null (builtin chains.json already carries the
// defaults). The emitted block is complete (unset params filled from default).
function resolveQuorum(settings) {
  const tuned = {
    k: settings.ensQuorumK,
    m: settings.ensQuorumM,
    timeoutMs: settings.ensQuorumTimeoutMs,
    anchor: settings.ensBlockAnchor,
    anchorTtlMs: settings.ensBlockAnchorTtlMs,
  };
  const deviates = Object.entries(tuned).some(
    ([key, value]) => value !== undefined && value !== LEGACY_QUORUM_DEFAULTS[key]
  );
  if (!deviates) return null;
  return { ...LEGACY_QUORUM_DEFAULTS, ...dropUndefined(tuned) };
}

// The public-RPC list the legacy settings store shipped as its default
// (DEFAULT_ENS_PUBLIC_RPC_PROVIDERS, gone since the registry), so the list a
// legacy settings.json holds unless the user edited it.
const LEGACY_DEFAULT_PUBLIC_RPC_URLS = [
  'https://ethereum.publicnode.com',
  'https://1rpc.io/eth',
  'https://eth.drpc.org',
  'https://eth-mainnet.public.blastapi.io',
  'https://eth.merkle.io',
  'https://cloudflare-eth.com',
  'https://rpc.ankr.com/eth',
  'https://rpc.flashbots.net',
  'https://eth.llamarpc.com',
];

// URLs builtin public rpc sources carried before, by source id. A saved
// config can still name them. eth-publicnode is still a builtin, at
// PublicNode's current URL. The others left the builtins: Ankr now asks for
// an API key (2026-10). On 2026-12-08 1RPC was shutting down, the keyless
// dRPC, Merkle and Blast API turned away calls (429), Cloudflare and
// Flashbots refused the Universal Resolver's eth_call, and LlamaRPC answered
// with a Cloudflare challenge.
const FORMER_BUILTIN_RPC_URLS = {
  'eth-publicnode': { '1': 'https://ethereum.publicnode.com' },
  'eth-ankr': { '1': 'https://rpc.ankr.com/eth' },
  'eth-blastapi': { '1': 'https://eth-mainnet.public.blastapi.io' },
  'eth-1rpc': { '1': 'https://1rpc.io/eth' },
  'eth-drpc-public': { '1': 'https://eth.drpc.org' },
  'eth-merkle': { '1': 'https://eth.merkle.io' },
  'eth-cloudflare': { '1': 'https://cloudflare-eth.com' },
  'eth-flashbots': { '1': 'https://rpc.flashbots.net' },
  'eth-llamarpc': { '1': 'https://eth.llamarpc.com' },
};

// Former builtin public RPCs already retired on release/0.8.9, before the
// registry, because they no longer answer without an API key. That branch's
// migration dropped them from a saved list before diffing it, so they count
// for nothing in it here either.
const RETIRED_PUBLIC_RPC_URLS = new Set(['https://rpc.ankr.com/eth']);

// The source id that carried `url` on chain 1 before, or null.
function formerBuiltinId(url) {
  const entry = Object.entries(FORMER_BUILTIN_RPC_URLS).find(([, coverage]) => coverage['1'] === url);
  return entry ? entry[0] : null;
}

// Whether a user-layer source saved under `id` only repeats the URLs that
// builtin carried before: a copy of a former builtin, not an endpoint the
// user chose. Treated as one, it would bring back a dropped server, or keep
// a renamed builtin on its old URL, and in both cases ahead of every
// builtin (a user source is queried first).
function isFormerBuiltinCopy(id, source) {
  const former = Object.prototype.hasOwnProperty.call(FORMER_BUILTIN_RPC_URLS, id)
    ? FORMER_BUILTIN_RPC_URLS[id]
    : null;
  if (!former || source?.role !== 'rpc' || source.keyed) return false;
  const coverage = Object.entries(source.coverage || {});
  return (
    coverage.length > 0 &&
    coverage.every(([cid, url]) => typeof url === 'string' && former[cid] === url.trim())
  );
}

// Diff an edited legacy public-RPC list against the default it was edited
// from. Returns { removed: [builtinId], added: {id: source} }, or null when
// the list is absent or makes no change to the builtin sources.
//   - A URL a builtin carries, now or before, keeps that builtin.
//   - A URL of a builtin that has left the builtins is not one the user
//     added: the legacy default named it.
//   - Only a builtin the legacy default named can have been taken off it.
//     One added to the builtins since was never on the list, so it stays on
//     whatever the list holds: a list naming only servers that left the
//     builtins still takes off a builtin it leaves out (PublicNode), the
//     same as it would with an own URL beside them, and never empties the
//     pool.
//   - Ankr was already retired on release/0.8.9 (it asks for an API key),
//     which dropped it from the list before diffing, so it does not count as
//     an entry: a list naming only Ankr reads as empty and keeps the builtins.
function diffPublicRpcList(userList, builtinSources) {
  if (!Array.isArray(userList)) return null;

  const builtinIdByUrl = new Map();
  for (const [id, src] of Object.entries(builtinSources)) {
    if (src.role === 'rpc' && !src.keyed && src.coverage && src.coverage['1']) {
      builtinIdByUrl.set(src.coverage['1'], id);
    }
  }
  const builtinIds = new Set(builtinIdByUrl.values());
  const builtinIdOf = (url) => {
    if (builtinIdByUrl.has(url)) return builtinIdByUrl.get(url);
    const formerId = formerBuiltinId(url);
    return builtinIds.has(formerId) ? formerId : null;
  };

  const userUrls = new Set(
    userList.map((u) => (u || '').trim()).filter((u) => u && !RETIRED_PUBLIC_RPC_URLS.has(u))
  );

  // An empty list is not "the user removed every RPC" — the legacy resolver
  // fell back to the default set when ensPublicRpcProviders was empty, so an
  // empty list means no customization. Keep the builtin sources.
  if (userUrls.size === 0) return null;

  const kept = new Set();
  const own = [];
  for (const url of userUrls) {
    const id = builtinIdOf(url);
    if (id) kept.add(id);
    else if (!formerBuiltinId(url)) own.push(url);
  }
  const onLegacyDefault = new Set(
    LEGACY_DEFAULT_PUBLIC_RPC_URLS.map(builtinIdOf).filter(Boolean)
  );
  const removed = [...onLegacyDefault].filter((id) => !kept.has(id));

  const added = {};
  own.forEach((url, i) => {
    added[`migrated-eth-rpc-${i}`] = {
      role: 'rpc',
      keyed: false,
      coverage: { '1': url },
    };
  });
  if (removed.length === 0 && own.length === 0) return null;
  return { removed, added };
}

// settings    — raw legacy settings.json
// builtinSources — endpoint-sources.json (to diff the edited RPC list against)
function migrateLegacyConfig({ settings = {}, builtinSources = {} } = {}) {
  const networks = {};
  const endpointSources = {};
  const removedSources = [];

  // ── Network 1 (Ethereum) — every legacy ENS key targets mainnet ──
  const net1 = {};
  const method = resolveMethod(settings);
  // builtin chains.json defaults mainnet to 'colibri' — only record a
  // deviation so an unmigrated user's network-config stays minimal.
  if (method !== 'colibri') {
    net1.verification = {
      primary: method,
      order:
        method === 'direct'
          ? ['myotis', 'direct', 'quorum']
          : ['myotis', 'quorum'],
      // The legacy UI selected one winning method; do not let a newly-added
      // verified fallback overtake it before the user saves the new policy.
      preferVerified: false,
    };
  }
  const quorum = resolveQuorum(settings);
  if (quorum) {
    net1.quorum = quorum;
  }
  // Only a kolibri-era user who turned ZK off needs recording (builtin
  // default is on); enableEnsQuorum=false is intentionally ignored — that
  // user upgrades to colibri like everyone else.
  if (settings.ensColibriZkProof === false) {
    net1.zkProof = false;
  }
  if (Object.keys(net1).length > 0) {
    networks['1'] = net1;
  }

  // Custom ENS RPC URL → a user endpoint source covering mainnet.
  if (settings.enableEnsCustomRpc === true) {
    const url = (settings.ensRpcUrl || '').trim();
    if (url) {
      endpointSources['migrated-eth-custom'] = {
        role: 'rpc',
        keyed: false,
        coverage: { '1': url },
      };
    }
  }

  // Edited public-RPC list → removed builtin sources + added user sources.
  const listDiff = diffPublicRpcList(settings.ensPublicRpcProviders, builtinSources);
  if (listDiff) {
    removedSources.push(...listDiff.removed);
    Object.assign(endpointSources, listDiff.added);
  }

  // Custom chains are not migrated: their rpcUrls live on the chain
  // definition in custom-chains.json, which network-registry's load()
  // already surfaces as endpoint sources — copying them here would
  // double every custom-chain RPC.
  return { networks, endpointSources, removedSources };
}

module.exports = { migrateLegacyConfig, isFormerBuiltinCopy };

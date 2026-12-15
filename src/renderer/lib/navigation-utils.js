import {
  applyEnsNamePreservation,
  deriveDisplayValue,
  formatOnchainAppDisplayUrl,
  parseOnchainAppUrl,
} from './url-utils.js';
import {
  getInternalPageName,
  getInterstitialDisplayName,
  getOnchainInterstitialTarget,
  isErrorPageUrl,
  isInterstitialPageUrl,
  isNewTabPageUrl,
  isOnchainInterstitialPageUrl,
  isTorPageUrl,
  parseEnsInput,
} from './page-urls.js';
import { isDwebNameHost } from './origin-utils.js';

// Extract the Ethereum name from an address bar value, or null if the value isn't
// a supported name-resolution input. Thin wrapper around `parseEnsInput` so the
// render-loop helpers (protocol icon, trust shield) share the single
// parsing implementation in `page-urls.js`.
const extractEnsName = (normalizedValue) => parseEnsInput(normalizedValue)?.name ?? null;

// Trust-shield state for the address bar. Returns `null` to hide the shield
// (non-name URLs, or names we haven't resolved this session). Otherwise
// returns `{ level, name, trust }` so the shield can render and the popover
// can fill in details.
const onchainIdentity = (value) => {
  const parsed = parseOnchainAppUrl(value);
  if (!parsed) return null;
  return { contract: parsed.address, chainId: parsed.chainId };
};

// The content label of a `bzz:`, `ipfs:` or `ipns:` page (freedom-core
// design 0009, Labels), in the design's proposed wording: the trust panel's
// content row. Main decides the label (a verified head's, or the plan's)
// and keeps a navigation's for its tab; a subresource never changes it.
export const CONTENT_TRUST_SENTENCE = {
  verified: 'Content verified by Freedom',
  latest_asserted: 'Content verified; latest version as reported by your node',
  node_asserted: "Content retrieved by Freedom's node",
  unverified: 'Content not verified: served by your external node as is',
};

// The shield for a page that has only its content label (a hash or CID
// host, or a name the chrome didn't resolve itself). A name's own shield
// stays its resolution's; its content label is a row in the popover.
//   - `latest_asserted` is verified content whose freshness is the node's
//     word: the verified shield, and the popover says so.
//   - `node_asserted` is the bundled nodes, which check what they retrieve
//     themselves: the neutral shield, as for an RPC the user configured.
const CONTENT_SHIELD_LEVEL = {
  verified: 'verified',
  latest_asserted: 'verified',
  node_asserted: 'user-configured',
  unverified: 'unverified',
};

const DWEB_PAGE_RE = /^(bzz|ipfs|ipns):\/\/([^/?#\s]+)/i;

const dwebPage = (url) => {
  const match = DWEB_PAGE_RE.exec(typeof url === 'string' ? url.trim() : '');
  return match ? { scheme: match[1].toLowerCase(), host: match[2].toLowerCase() } : null;
};

const isSameDwebPage = (url, page) => {
  const other = dwebPage(url);
  return Boolean(other && other.scheme === page.scheme && other.host === page.host);
};

// The content label for what the address bar shows: the tab's committed
// dweb page's (`dwebContent`, `{ url, content }`), while the address bar
// names that page, by its URL (`bzz://<hash>/…`, `bzz://name.eth/…`), by
// the name it was loaded as, or by a name that resolved to it (an
// `ens://` display over an `ipns://` key). Anything else, an edited
// address among them, has none.
export const resolveDwebContent = ({
  value = '',
  dwebContent = null,
  ensUriByName = new Map(),
} = {}) => {
  const content = dwebContent?.content;
  if (!Object.hasOwn(CONTENT_TRUST_SENTENCE, content || '')) return null;
  const page = dwebPage(dwebContent.url);
  if (!page) return null;
  const normalizedValue = value.trim().toLowerCase();
  if (isSameDwebPage(normalizedValue, page)) return content;
  const name = extractEnsName(normalizedValue);
  if (name && (name === page.host || isSameDwebPage(ensUriByName.get(name), page))) {
    return content;
  }
  return null;
};

const shortHost = (host) => (host.length > 26 ? `${host.slice(0, 12)}…${host.slice(-10)}` : host);

export const resolveTrustBadge = ({
  value = '',
  ensTrustByName = new Map(),
  onchainProvenance = null,
  dwebContent = null,
  ensUriByName = new Map(),
} = {}) => {
  const normalizedValue = value.toLowerCase();
  const identity = onchainIdentity(normalizedValue);
  if (
    identity &&
    onchainProvenance?.trust?.level &&
    Number(onchainProvenance.chainId) === identity.chainId &&
    onchainProvenance.contract?.toLowerCase() === identity.contract
  ) {
    const shortContract = `${identity.contract.slice(0, 12)}…${identity.contract.slice(-10)}`;
    return {
      kind: 'onchain',
      level: onchainProvenance.trust.level,
      name: `web3://${shortContract}`,
      trust: onchainProvenance.trust,
      provenance: onchainProvenance,
    };
  }
  const content = resolveDwebContent({ value: normalizedValue, dwebContent, ensUriByName });
  const ensName = extractEnsName(normalizedValue);
  const trust = ensName ? ensTrustByName.get(ensName) : null;
  if (trust?.level) {
    return { level: trust.level, name: ensName, trust, ...(content && { content }) };
  }
  if (!content) return null;
  // A page with its content label alone. `trust` is the tab's record, so a
  // new navigation's label reads as a different badge.
  const page = dwebPage(dwebContent.url);
  return {
    kind: 'content',
    level: CONTENT_SHIELD_LEVEL[content],
    name: `${page.scheme}://${shortHost(page.host)}`,
    trust: dwebContent,
    content,
    description: CONTENT_TRUST_SENTENCE[content],
    uri: `${page.scheme}://${page.host}`,
  };
};

// One-sentence status shown at the top of the trust popover, below the ENS
// name. Keyed on trust level (and, for verified, on the resolution method).
// Lookup misses (unknown level) yield `null` from `buildTrustRows({...}).status`
// and the caller decides how to handle. Exported because the wallet review
// surface reuses these as tooltip copy — keep the vocabulary in one place.
export const TRUST_STATUS_SENTENCE = {
  verified: 'ENS resolution verified',
  'verified-colibri': 'ENS resolution verified',
  'user-configured': 'Resolved with your configured RPC',
  unverified: 'ENS resolution not verified',
  conflict: 'Verification failed: RPCs disagree',
};

const nameSystemLabel = (trust = {}) => {
  if (trust.system === 'tezos') return 'Tezos Domains';
  if (trust.system === 'wns') return 'WNS';
  if (trust.system === 'gns') return 'GNS';
  return 'ENS';
};

export const getTrustStatusSentence = (statusKey, trust = {}) => {
  if (statusKey === 'verified' || statusKey === 'verified-colibri') {
    return `${nameSystemLabel(trust)} resolution verified`;
  }
  if (statusKey === 'unverified') {
    return `${nameSystemLabel(trust)} resolution not verified`;
  }
  return TRUST_STATUS_SENTENCE[statusKey] || null;
};

const getOnchainTrustStatusSentence = (level) => {
  if (level === 'verified') return 'Onchain application retrieval verified';
  if (level === 'user-configured') return 'Loaded with your configured RPC';
  if (level === 'unverified') return 'Onchain application retrieval not verified';
  if (level === 'conflict') return 'Verification failed: RPCs disagree';
  return null;
};

// How far an `unverified` answer got toward the quorum: how many public RPCs
// agreed on it, and how many were required when the trust says. It is not
// always one RPC: a wave with fewer endpoints than the configured M
// (deviation `reduced-quorum-wave`) and, since cored 0.42.0, two waves
// judged together below M (`cross-wave-agreement`) give two or more agreeing
// endpoints and still `unverified` (freedom-core design 0004). The trust's
// `quorum.m` is the M the core judged that wave by, the configured M capped
// at the wave's endpoints. When as many agreed as that, the configured M
// was higher and the trust doesn't carry it, so `required` is null.
export const unverifiedAgreement = (trust) => {
  const agreed = Array.isArray(trust?.agreed) ? trust.agreed.length : 0;
  const m = Number(trust?.quorum?.m);
  return { agreed, required: Number.isInteger(m) && m > agreed ? m : null };
};

// Long-form warning for a recipient name whose forward lookup completed
// without cryptographic proof or public-RPC quorum. The send flow still
// shows the resolved address, but the name should not look verified.
export const describeUnverifiedForward = (name) =>
  name
    ? `The address for "${name}" resolved without cryptographic or RPC quorum verification. Treat the name as untrusted unless you trust the source.`
    : `This ENS address resolved without cryptographic or RPC quorum verification. Treat it as untrusted unless you trust the source.`;

// Long-form warning for a recipient whose reverse record exists but
// doesn't forward-verify back to the address. The claimed name is NOT
// rendered as visible text anywhere — only as tooltip text on a warning
// glyph — so a phisher can't lean on its visual plausibility.
// `cause: 'unnormalized'` is a claim that does resolve back but isn't its
// own ENS normalization (`vitaIik.eth`, a capital I): saying it doesn't
// resolve back would be false, and a user who checks would dismiss the warning.
export const describeUnverifiedReverse = (claimedName, cause = null) =>
  cause === 'unnormalized'
    ? claimedName
      ? `This address claims to be "${claimedName}", but that isn't a normalized ENS name, so it can look like a different name. Treat the name as untrusted — could be a spoofing attempt.`
      : `This address has a primary name set, but it isn't a normalized ENS name, so it can look like a different name. Treat the claim as untrusted.`
    : claimedName
    ? `This address claims to be "${claimedName}", but the name doesn't forward-resolve back to it. Treat the name as untrusted — could be a stale record or a spoofing attempt.`
    : `This address has a primary name set, but it doesn't forward-verify back. Treat the claim as untrusted.`;

// Friendly names for the network row, keyed by the URI's protocol scheme
// (the `bzz` / `ipfs` / `ipns` prefix from the resolved contenthash URI).
// Anything not in the table is shown uppercased.
const TRUST_NETWORK_NAME = {
  ipfs: 'IPFS',
  bzz: 'Swarm',
};

// Hash-row label, keyed by URI scheme. "CID" is IPFS-specific; others
// fall through to the more generic "Content Hash" so the row still
// describes the underlying reference accurately.
const TRUST_HASH_LABEL = {
  ipfs: 'CID',
  bzz: 'Hash',
};

// `state.ensProtocols` stores the resolver's friendly names (`'swarm'`,
// `'ipfs'`, `'ipns'`) while URI schemes use `'bzz'` / `'ipfs'` / `'ipns'`.
// Normalize so both paths feed the lookup tables with the same key. This
// only matters when the URI itself is missing — the URI-parse path
// already produces `'bzz'` directly.
const protoToScheme = (proto) => (proto === 'swarm' ? 'bzz' : proto);

// Network + hash content rows are the same across every resolution method —
// they describe the resolved URI, not how we verified it. Extracted so the
// Colibri branch (which skips the per-method trust rows above) and the
// legacy branch share the rendering shape.
const buildContentRows = ({ uri = '', proto = '' } = {}) => {
  const uriMatch = uri.match(/^([a-z][a-z0-9+.-]*):\/\/(.+)$/i);
  const scheme = uriMatch
    ? uriMatch[1].toLowerCase()
    : protoToScheme((proto || '').toLowerCase());
  const body = uriMatch ? uriMatch[2] : '';

  const networkName = scheme
    ? TRUST_NETWORK_NAME[scheme] || scheme.toUpperCase()
    : '';
  const hashLabel = TRUST_HASH_LABEL[scheme] || 'Content Hash';

  const contentRows = [];
  if (networkName) {
    contentRows.push({ label: 'Network', display: networkName, copy: '' });
  }
  if (body) {
    contentRows.push({
      label: hashLabel,
      display: body,
      copy: body,
      autoFit: body,
    });
  }
  return contentRows;
};

const buildOnchainContentRows = (provenance) => [
  {
    label: 'Network',
    display: provenance.network || `Chain ${provenance.chainId}`,
    copy: '',
  },
  {
    label: 'Contract',
    display: provenance.contract,
    copy: provenance.contract,
    autoFit: provenance.contract,
  },
  {
    label: 'HTML hash',
    display: provenance.htmlHash,
    copy: provenance.htmlHash,
    autoFit: provenance.htmlHash,
  },
];

// The content row: the label's sentence on a line of its own, below the
// rows that say what the name resolved to.
const contentTrustRow = (content) => ({
  label: '',
  display: CONTENT_TRUST_SENTENCE[content],
  copy: '',
  wrap: true,
});

// Pure helper that turns a `(trust, level, uri, proto)` tuple into the
// data the popover renders: a status sentence and two ordered arrays of
// row descriptors for the trust and content sections. Each row is
// `{ label, display, copy, autoFit?, wrap? }` — `copy` is the empty string
// for non-clickable summary rows, `autoFit` carries the value to feed
// `fitFieldValueToWidth` for middle-truncation, and `wrap` marks a sentence
// row (no label) that wraps rather than truncating. `content` is the page's
// content label, if it has one: a row after the content rows, or, for a
// `kind: 'content'` badge, the status itself. The DOM build step in
// navigation.js consumes these arrays without re-deriving anything.
export const buildTrustRows = ({
  trust = {},
  level = '',
  uri = '',
  proto = '',
  onchainProvenance = null,
  content = null,
  kind = null,
} = {}) => {
  const hasContent = Object.hasOwn(CONTENT_TRUST_SENTENCE, content || '');
  // A page with its content label alone: the label is the status, and the
  // page's own reference the content rows (none for a name host, which
  // names no hash).
  if (kind === 'content') {
    const page = dwebPage(uri);
    return {
      status: hasContent ? CONTENT_TRUST_SENTENCE[content] : null,
      trustRows: [],
      contentRows:
        page && isDwebNameHost(page.host)
          ? buildContentRows({ proto: page.scheme })
          : buildContentRows({ uri }),
    };
  }
  const method = trust.method;
  const isColibri = level === 'verified' && method === 'colibri';
  const isMyotis = method === 'myotis';
  const statusKey = isColibri ? 'verified-colibri' : level;
  const status = onchainProvenance
    ? getOnchainTrustStatusSentence(level)
    : getTrustStatusSentence(statusKey, trust);
  const contentRows = () => {
    if (onchainProvenance) return buildOnchainContentRows(onchainProvenance);
    const rows = buildContentRows({ uri, proto });
    return hasContent ? [...rows, contentTrustRow(content)] : rows;
  };

  const agreed = Array.isArray(trust.agreed) ? trust.agreed : [];
  const queried = Array.isArray(trust.queried) ? trust.queried : [];
  const dissented = Array.isArray(trust.dissented) ? trust.dissented : [];
  const blockNumber =
    trust.block && typeof trust.block === 'object' ? trust.block.number : trust.block;

  const trustRows = [];
  const pushBlockRow = () => {
    if (blockNumber === undefined || blockNumber === null || blockNumber === '') return;
    const num = String(blockNumber);
    trustRows.push({ label: 'Block', display: num, copy: num });
  };

  // Every cryptographically verified method starts with the same summary
  // shape: who verified the answer, what evidence backs it, and the pinned
  // block when available. Method-specific source details follow afterward.
  // Myotis verifies locally against beacon-anchored state, so there is no
  // server row to show.
  if (isMyotis) {
    trustRows.push({
      label: 'Verified by',
      display: 'Myotis light client',
      copy: '',
    });
    trustRows.push({
      label: 'Evidence',
      display: trust.finality === 'optimistic'
        ? 'Optimistic beacon proof (not finalized)'
        : 'Beacon-finalized proof',
      copy: '',
    });
    pushBlockRow();
    return { status, trustRows, contentRows: contentRows() };
  }

  if (isColibri) {
    trustRows.push({ label: 'Verified by', display: 'Colibri', copy: '' });
    trustRows.push({
      label: 'Evidence',
      display: trust.proof || 'Cryptographic proof',
      copy: '',
    });
    pushBlockRow();
    if (trust.prover) {
      trustRows.push({
        label: 'Server',
        display: trust.prover,
        copy: trust.prover,
        autoFit: trust.prover,
      });
    }
    return { status, trustRows, contentRows: contentRows() };
  }

  // RPC-backed methods use the same summary fields while keeping the status
  // honest: configured answers, and answers too few RPCs agreed on (one, or
  // fewer than the quorum's M), were resolved, not independently verified.
  // Individual endpoints remain visible below the summary for auditability
  // and copy-to-clipboard.
  if (level === 'verified') {
    const rpcNoun = queried.length === 1 ? 'public RPC' : 'public RPCs';
    trustRows.push({
      label: 'Verified by',
      display: queried.length
        ? `${agreed.length} of ${queried.length} ${rpcNoun}`
        : 'Public RPC quorum',
      copy: '',
    });
    trustRows.push({ label: 'Evidence', display: 'Matching RPC responses', copy: '' });
  } else if (level === 'user-configured') {
    trustRows.push({ label: 'Resolved by', display: 'Your configured RPC', copy: '' });
    trustRows.push({ label: 'Evidence', display: 'Trusted endpoint response', copy: '' });
  } else if (level === 'unverified') {
    const agreement = unverifiedAgreement(trust);
    if (agreement.agreed >= 2) {
      trustRows.push({
        label: 'Resolved by',
        display:
          queried.length >= agreement.agreed
            ? `${agreement.agreed} of ${queried.length} public RPCs agreed`
            : `${agreement.agreed} public RPCs agreed`,
        copy: '',
      });
      trustRows.push({
        label: 'Evidence',
        display: agreement.required
          ? `Matching responses, fewer than the ${agreement.required} required`
          : 'Matching responses, fewer than required',
        copy: '',
      });
    } else {
      trustRows.push({ label: 'Resolved by', display: 'A single public RPC', copy: '' });
      trustRows.push({
        label: 'Evidence',
        display: 'Single response (not independently verified)',
        copy: '',
      });
    }
  } else if (level === 'conflict') {
    const rpcNoun = queried.length === 1 ? 'public RPC' : 'public RPCs';
    trustRows.push({
      label: 'Checked by',
      display: `${queried.length} ${rpcNoun}`,
      copy: '',
    });
    trustRows.push({ label: 'Evidence', display: 'Conflicting RPC responses', copy: '' });
  }

  pushBlockRow();

  if (level === 'user-configured' && agreed.length > 0) {
    trustRows.push({
      label: 'Server',
      display: agreed[0],
      copy: agreed[0],
      autoFit: agreed[0],
    });
  } else {
    agreed.forEach((host, idx) => {
      trustRows.push({
        label: `RPC ${idx + 1}`,
        display: host,
        copy: host,
        autoFit: host,
      });
    });
  }

  // Dissenting RPCs only appear in conflict cases. Number them when
  // there's more than one so they don't all read identically.
  if (dissented.length === 1) {
    trustRows.push({
      label: 'Dissenting RPC',
      display: dissented[0],
      copy: dissented[0],
      autoFit: dissented[0],
    });
  } else {
    dissented.forEach((host, idx) => {
      trustRows.push({
        label: `Dissenting RPC ${idx + 1}`,
        display: host,
        copy: host,
        autoFit: host,
      });
    });
  }

  return { status, trustRows, contentRows: contentRows() };
};

export const resolveProtocolIconType = ({
  value = '',
  ensProtocols = new Map(),
  currentPageSecure = false,
} = {}) => {
  const normalizedValue = value.toLowerCase();

  // Transport scheme wins first: the URL itself tells us what protocol the
  // page uses, regardless of whether the host happens to be an ENS name. This
  // matters for the post-resolution display forms (`bzz://name.eth`,
  // `ipfs://name.eth`, `ipns://name.eth`) — the protocol icon should match
  // the transport even before we've cached an `ensProtocols` entry.
  if (normalizedValue.startsWith('bzz://')) return 'swarm';
  if (normalizedValue.startsWith('ipfs://')) return 'ipfs';
  if (normalizedValue.startsWith('ipns://')) return 'ipns';
  if (normalizedValue.startsWith('web3://')) return 'onchain';
  if (normalizedValue.startsWith('rad://')) return 'radicle';
  // Internal pages aren't network-served, but we still surface the
  // neutral globe (same icon `rad://` falls back to when its integration
  // is disabled) so the address bar always carries some leading mark
  // and never reuses the trust shield from a previous ENS page.
  if (normalizedValue.startsWith('freedom://')) return 'http';
  if (normalizedValue.startsWith('freedom-preview://') || normalizedValue === 'workspace preview') {
    return 'http';
  }

  // Bare ENS / legacy `ens://` falls back to the cached resolved protocol.
  const ensName = extractEnsName(normalizedValue);
  if (ensName) {
    return ensProtocols.get(ensName) || 'http';
  }

  if (normalizedValue.startsWith('https://') || currentPageSecure) {
    return 'https';
  }

  return 'http';
};

export const buildRadicleDisabledUrl = (baseHref, inputValue = '') => {
  const errorUrl = new URL('pages/rad-browser.html', baseHref);
  errorUrl.searchParams.set('error', 'disabled');
  if (inputValue) {
    errorUrl.searchParams.set('input', inputValue);
  }
  return errorUrl.toString();
};

export const getRadicleDisplayUrl = (url) => {
  if (!url || !url.includes('rad-browser.html')) return null;
  try {
    const parsed = new URL(url);
    const rid = parsed.searchParams.get('rid');
    const path = parsed.searchParams.get('path') || '';
    if (rid) {
      return `rad://${rid}${path}`;
    }
  } catch {
    // Ignore parse errors.
  }
  return null;
};

// Schemes whose host is a content-addressed root rather than a DNS name.
// All three are registered as *standard* schemes in the renderer
// (`registerSchemesAsPrivileged`, src/main/index.js), so Chromium's URL
// canonicalization lower-cases that host — which is destructive here, unlike
// for DNS: a CIDv0 base58 root
// (`ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG`) folded to lower
// case is no longer valid base58, let alone the same CID, and `ens-resolver.js`
// emits exactly that form on purpose (byte-compatibility with bookmarks and
// history written by the previous resolver). Node's URL treats these schemes
// as opaque and leaves the host intact, so the fold — and this restore — only
// happen in the renderer; `test-e2e/ens-history-traversal.spec.js` pins it
// against real Chromium.
const CONTENT_ADDRESSED_ROOT_RE = /^(bzz|ipfs|ipns):\/\/([^/?#]+)/i;

export const applyEnsSuffix = (targetUri, suffix = '') => {
  if (!suffix) {
    return targetUri;
  }

  try {
    const resolved = new URL(suffix, targetUri).toString();
    const base = CONTENT_ADDRESSED_ROOT_RE.exec(targetUri);
    if (!base) return resolved;
    const rewritten = CONTENT_ADDRESSED_ROOT_RE.exec(resolved);
    // Only ever put back a root the resolution kept, modulo case: a suffix
    // that is itself an absolute URL legitimately moves off this root, and
    // that is left alone.
    if (
      !rewritten ||
      rewritten[2] === base[2] ||
      rewritten[2].toLowerCase() !== base[2].toLowerCase()
    ) {
      return resolved;
    }
    return `${rewritten[1]}://${base[2]}${resolved.slice(rewritten[0].length)}`;
  } catch {
    return `${targetUri.replace(/\/+$/, '')}${suffix}`;
  }
};

export const extractEnsResolutionMetadata = (targetUri, ensName) => {
  const knownEnsPairs = [];
  let resolvedProtocol = null;

  const bzzMatch = targetUri.match(/^bzz:\/\/([a-fA-F0-9]+)/);
  if (bzzMatch) {
    knownEnsPairs.push([bzzMatch[1].toLowerCase(), ensName]);
    resolvedProtocol = 'swarm';
  }

  // A bzz root is hex, so `applyEnsNamePreservation` can fold both sides of the
  // comparison losslessly — and does. IPFS/IPNS roots are stored, and matched,
  // verbatim on purpose. `ens-resolver.js` emits them in base58 (CIDv0 `Qm…`,
  // peer-ID multihash `12D3…`) for byte-compatibility with the history and
  // bookmark entries the previous resolver wrote, and base58 case is
  // load-bearing: a case-folded root is a *different*, unresolvable reference
  // rather than a sloppier spelling of this name's content. `buildGatewayUrl`
  // (src/main/ipfs/ipfs-protocol.js) answers a lowercased `Qm…`/`12D3…` host
  // with a 400 for exactly that reason — checked against the handler itself on
  // 2026-09-22 — and Chromium folds the host of every standard-scheme URL it
  // parses, so a folded root only ever reaches the address bar attached to a
  // page that cannot load. Matching these case-insensitively would paint an ENS
  // name over that page; keep the comparison exact.
  const ipfsMatch = targetUri.match(/^ipfs:\/\/([A-Za-z0-9]+)/);
  if (ipfsMatch) {
    knownEnsPairs.push([ipfsMatch[1], ensName]);
    resolvedProtocol = 'ipfs';
  }

  const ipnsMatch = targetUri.match(/^ipns:\/\/([A-Za-z0-9.-]+)/);
  if (ipnsMatch) {
    knownEnsPairs.push([ipnsMatch[1], ensName]);
    // Track IPNS distinctly from IPFS so the protocol icon and transport
    // display reflect the actual contenthash transport (an IPNS-backed
    // ENS name was being mis-displayed as `ipfs://name.eth` otherwise).
    resolvedProtocol = 'ipns';
  }

  return {
    knownEnsPairs,
    resolvedProtocol,
  };
};

export const deriveDisplayAddress = ({
  url = '',
  bzzRoutePrefix,
  homeUrlNormalized,
  ipfsRoutePrefix = null,
  ipnsRoutePrefix = null,
  radicleApiPrefix = null,
  knownEnsNames = new Map(),
} = {}) => {
  if (url.startsWith('freedom-preview://')) return 'Workspace preview';
  // A new-tab page derives to an empty address bar. `deriveDisplayValue`
  // already does that for the home page (it compares against
  // `homeUrlNormalized`), but the private window's start page is an internal
  // page like any other and would otherwise paint its own `file://…` path —
  // or, via the internal-page branch above, `freedom://private`. Chrome's
  // Incognito NTP shows an empty omnibox, same as the normal NTP. See #312.
  if (isNewTabPageUrl(url)) return '';

  const display = deriveDisplayValue(
    url,
    bzzRoutePrefix,
    homeUrlNormalized,
    ipfsRoutePrefix,
    ipnsRoutePrefix,
    radicleApiPrefix
  );

  return applyEnsNamePreservation(display, knownEnsNames);
};

// ENS-host transport URLs (`bzz://name.eth/...`, `ipfs://name.eth/...`,
// `ipns://name.eth/...`) cannot be turned into a gateway path here — the
// host has to be resolved to a CID/hash first via the ENS resolver. The
// caller (`loadTarget` view-source branch) handles that and passes the
// already-resolved transport URI back through this function, so we only
// need to skip ENS hosts in the strict "host is hex/CID/IPNS-id" branches
// below.

export const buildViewSourceNavigation = ({
  value = '',
  bzzRoutePrefix,
  homeUrlNormalized,
  ipfsRoutePrefix = null,
  ipnsRoutePrefix = null,
  radicleApiPrefix = null,
  knownEnsNames = new Map(),
} = {}) => {
  const innerUrl = value.startsWith('view-source:') ? value.slice(12) : value;

  const bzzMatch = innerUrl.match(/^bzz:\/\/([a-fA-F0-9]+)(\/.*)?$/);
  if (bzzMatch && !isDwebNameHost(bzzMatch[1])) {
    const hash = bzzMatch[1];
    const path = bzzMatch[2] || '/';
    return {
      addressValue: value,
      loadUrl: `view-source:${bzzRoutePrefix}${hash}${path}`,
    };
  }

  const ipfsMatch = innerUrl.match(/^ipfs:\/\/([A-Za-z0-9]+)(\/.*)?$/);
  if (ipfsMatch && !isDwebNameHost(ipfsMatch[1])) {
    const cid = ipfsMatch[1];
    const path = ipfsMatch[2] || '';
    return {
      addressValue: value,
      loadUrl: `view-source:${ipfsRoutePrefix}${cid}${path}`,
    };
  }

  const ipnsMatch = innerUrl.match(/^ipns:\/\/([A-Za-z0-9.-]+)(\/.*)?$/);
  if (ipnsMatch && !isDwebNameHost(ipnsMatch[1])) {
    const name = ipnsMatch[1];
    const path = ipnsMatch[2] || '';
    return {
      addressValue: value,
      loadUrl: `view-source:${ipnsRoutePrefix}${name}${path}`,
    };
  }

  const displayInner = deriveDisplayAddress({
    url: innerUrl,
    bzzRoutePrefix,
    homeUrlNormalized,
    ipfsRoutePrefix,
    ipnsRoutePrefix,
    radicleApiPrefix,
    knownEnsNames,
  });

  return {
    addressValue: `view-source:${displayInner || innerUrl}`,
    loadUrl: value,
  };
};

export const deriveSwitchedTabDisplay = ({
  url = '',
  isLoading = false,
  addressBarSnapshot = '',
  addressBarPendingInput = null,
  isViewingSource = false,
  bzzRoutePrefix,
  homeUrlNormalized,
  ipfsRoutePrefix = null,
  ipnsRoutePrefix = null,
  radicleApiPrefix = null,
  knownEnsNames = new Map(),
} = {}) => {
  // An uncommitted address-bar edit is per-tab state in Chrome: a tab you left
  // mid-edit is still mid-edit when you come back, whether or not it happens
  // to be loading. `addressBarPendingInput` is a string only while the user
  // has such an edit in flight (`address-bar-edit.js`), so the empty draft of
  // a bar the user cleared restores as empty rather than falling through to
  // the committed URL. See #314.
  if (typeof addressBarPendingInput === 'string') {
    return addressBarPendingInput;
  }

  if (isLoading && addressBarSnapshot) {
    return addressBarSnapshot;
  }

  const strippedUrl = url.startsWith('view-source:') ? url.slice(12) : url;
  // A tab parked on a name-resolution interstitial restores the blocked name
  // (`lagged.tez`), never the interstitial's `file://` path — same rule the
  // active-tab did-navigate handler applies, and on the same input: the test
  // is against the committed URL itself, not the `view-source:` inner URL, so
  // both surfaces agree on what counts as an interstitial. The name is empty
  // only when the page was opened without its `name` param; an empty address
  // bar is the fail-safe there, since the on-disk path must not be shown
  // either. See #235.
  if (isInterstitialPageUrl(url)) {
    return getInterstitialDisplayName(url) || '';
  }

  // The onchain trust gate is the same kind of page, but carries the blocked
  // app in `target=` instead of `name=`: restore the `web3://` app identity
  // the active-tab did-navigate handler shows, never the gate's own `file://`
  // URL — which additionally carries the single-use approval token. An
  // unparseable/absent target falls back to an empty address bar rather than
  // the on-disk path, same fail-safe as the name interstitials. See #235.
  //
  // Unlike the name interstitials above, the test runs on the *stripped* URL
  // as well: `view-source:` of the gate is refused at dispatch, but if such a
  // tab exists anyway (session restore, a pre-fix history entry) a switch
  // back to it must not repaint the token into the address bar either — so
  // that case fails safe to a blank address bar rather than
  // `view-source:<gate URL>`.
  if (isOnchainInterstitialPageUrl(strippedUrl)) {
    if (strippedUrl !== url) return '';
    const target = getOnchainInterstitialTarget(url);
    return (target && formatOnchainAppDisplayUrl(target)) || '';
  }

  // A tab parked on `pages/error.html?...&url=<original>` should restore the
  // friendly original target (e.g. `ipfs://vitalik.eth`), not the raw
  // `file://.../error.html?...` URL Chromium actually committed. Mirrors the
  // active-tab did-navigate handler, which derives the address bar from the
  // error page's `url` param. A Tor window's notice for a page waiting on Tor
  // restores that page the same way (#1497).
  const urlToDerive =
    getOriginalUrlFromErrorPage(strippedUrl) || getHeldUrlFromTorNotice(strippedUrl) || strippedUrl;
  // New-tab pages (home, and the private window's start page) show an empty
  // address bar rather than their `freedom://<page>` name — see #312 and
  // `isNewTabPageUrl`. `home` reached the same empty result by falling through
  // to `deriveDisplayAddress`; `private` did not.
  if (isNewTabPageUrl(urlToDerive)) return '';
  const internalPageName = getInternalPageName(urlToDerive);
  if (internalPageName) {
    return `freedom://${internalPageName}`;
  }

  let display = deriveDisplayAddress({
    url: urlToDerive,
    bzzRoutePrefix,
    homeUrlNormalized,
    ipfsRoutePrefix,
    ipnsRoutePrefix,
    radicleApiPrefix,
    knownEnsNames,
  });

  if (display === homeUrlNormalized) {
    display = '';
  }

  if (isViewingSource && display) {
    return `view-source:${display}`;
  }

  return display;
};

export const getBookmarkBarState = ({
  url = '',
  bookmarkBarOverride = false,
  homeUrl = '',
  homeUrlNormalized = '',
} = {}) => {
  const isHomePage = url === homeUrlNormalized || url === homeUrl || !url;

  return {
    isHomePage,
    visible: isHomePage || bookmarkBarOverride,
  };
};

// The friendly target an error page is standing in for, or null when `url`
// isn't *our* error page. The chrome test is `isErrorPageUrl` (exact match on
// the shell's own `pages/error.html`) rather than a `/error.html?` substring:
// the `url` param is echoed straight into the address bar and the protocol
// icon, so a remote `https://evil.test/error.html?url=bzz://vitalik.eth` would
// otherwise get to pick both while rendering attacker HTML. See #235.
export const getOriginalUrlFromErrorPage = (url) => {
  if (!isErrorPageUrl(url)) {
    return null;
  }

  try {
    return new URL(url).searchParams.get('url');
  } catch {
    return null;
  }
};

// The page a Tor window's notice stands for: main shows the Tor page's notice
// in place of a load it holds back until Tor is connected, and names that load
// in its `url` (tor-window.js#torNoticeUrl). The address bar keeps showing it,
// as it does the error page's, rather than the Tor page's empty start-page
// address (#1497). Null for anything else, the plain Tor page included.
// Anchored to our own Tor page, like the error page above.
export const getHeldUrlFromTorNotice = (url) => {
  if (!isTorPageUrl(url)) return null;
  try {
    return new URL(url).searchParams.get('url') || null;
  } catch {
    return null;
  }
};

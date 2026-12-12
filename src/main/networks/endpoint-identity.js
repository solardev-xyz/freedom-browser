// Which provider an RPC endpoint reaches (#1094).
//
// A quorum counts providers, not URL strings. Two URLs that reach one
// provider would let it agree with itself and have its answer labelled
// verified: a trailing slash, two paths, two API keys, or `localhost` and
// `127.0.0.1`. freedom-core knows endpoints only by reference, one per
// (chain, URL), so main names the provider each one reaches
// (`providerNumbers`, #1097): the core's quorums count each provider once,
// and Direct keeps every URL to fail over to.
//
// Two URLs are one provider when:
// - they name the same host, whatever their scheme, port, path, query or
//   key. A host's ports are one operator's;
// - both are on this machine: `localhost`, `*.localhost`, 127.0.0.0/8,
//   `::1`, an IPv4-mapped 127 address, or the unspecified `0.0.0.0` or
//   `::`, which dial this machine too. Every loopback endpoint is one trust
//   domain, whatever its port or address: a local process can listen on, or
//   forward itself to, as many ports and loopback addresses as it likes, so
//   a second one proves nothing. This over-merges on purpose: two separate
//   local nodes count once. That costs availability only (with m = 2 they
//   make no quorum, and a read falls to Direct, unverified); it can never
//   label an answer verified that wasn't;
// - both hosts are under one provider's `providerDomains` in the
//   endpoint-sources catalog: a keyed provider such as Alchemy, Infura or
//   DRPC is one provider whatever its key, path or host.
// A URL that doesn't parse, or has no host, is its own provider, by its
// exact text.
//
// Two different hostnames are still two providers, even when DNS, a
// redirect or one operator takes both to one node (#1100): that needs an
// explicit operator identity, not a lookup here.
//
// The Safe E2E names its two loopback endpoints as two providers through a
// test-only seam that a packaged build never honors
// (e2e-provider-identities.js).

const net = require('node:net');
const catalog = require('../../shared/endpoint-sources.json');
const { urlKey, activeProviderIdentityOverrides } = require('./e2e-provider-identities');

// [{ id, domains }] from the builtin catalog. Only the builtin catalog
// names provider domains: a user source can't merge other providers.
function catalogProviders(sources) {
  const providers = [];
  for (const [id, source] of Object.entries(sources || {})) {
    const domains = Array.isArray(source?.providerDomains)
      ? source.providerDomains
          .filter((domain) => typeof domain === 'string')
          .map((domain) => domain.trim().toLowerCase().replace(/\.+$/, ''))
          .filter((domain) => domain.includes('.'))
      : [];
    if (domains.length) providers.push({ id, domains });
  }
  return providers;
}

const PROVIDERS = catalogProviders(catalog);

// A URL's hostname without IPv6 brackets or trailing dots. The URL parser
// has already lowercased an http(s) host.
function bareHost(hostname) {
  return hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

// Whether `host` dials this machine. WHATWG URLs already write every IPv4
// form as dotted quads and IPv6 in its shortest form, IPv4-mapped addresses
// as `::ffff:7f00:1`.
function isLoopbackHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = net.isIP(host);
  if (version === 4) return host.split('.')[0] === '127' || host === '0.0.0.0';
  if (version === 6) {
    return (
      host === '::1' ||
      host === '::' ||
      host === '::ffff:0:0' ||
      /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)
    );
  }
  return false;
}

function providerOf(host, providers) {
  return providers.find(({ domains }) =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
  );
}

/**
 * The provider `url` reaches, as a key: equal keys are one provider.
 *
 * @param {string} url
 * @param {Array<{id: string, domains: string[]}>} [providers] - the
 *   catalog's providers, for tests
 * @param {Map<string, string> | null} [overrides] - the E2E's test-only
 *   labels (e2e-provider-identities.js), off unless that file allows them
 * @returns {string}
 */
function endpointIdentity(
  url,
  providers = PROVIDERS,
  overrides = activeProviderIdentityOverrides()
) {
  const label = overrides?.get(urlKey(url));
  if (label !== undefined) return `e2e:${label}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `url:${url}`;
  }
  const host = bareHost(parsed.hostname);
  if (!host) return `url:${url}`;
  if (isLoopbackHost(host)) return 'loopback';
  const provider = providerOf(host, providers);
  if (provider) return `provider:${provider.id}`;
  return `host:${host}`;
}

/**
 * `urls` with each provider once, at its first place: the first URL listed
 * for a provider is the one used.
 *
 * @param {string[]} urls
 * @param {Array<{id: string, domains: string[]}>} [providers]
 * @param {Map<string, string> | null} [overrides]
 * @returns {string[]}
 */
function distinctEndpoints(
  urls,
  providers = PROVIDERS,
  overrides = activeProviderIdentityOverrides()
) {
  const seen = new Set();
  const out = [];
  for (const url of urls || []) {
    const identity = endpointIdentity(url, providers, overrides);
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(url);
  }
  return out;
}

/**
 * Each URL's provider as a number, the first provider listed 0, the next 1:
 * what the core's quorums count (freedom-core design 0005 and 0004, #1097).
 * The numbers name no host, so the core, which knows endpoints only by
 * reference, learns nothing more from them than that two are one provider.
 *
 * @param {string[]} urls
 * @param {Array<{id: string, domains: string[]}>} [providers]
 * @param {Map<string, string> | null} [overrides]
 * @returns {Map<string, number>} by URL
 */
function providerNumbers(
  urls,
  providers = PROVIDERS,
  overrides = activeProviderIdentityOverrides()
) {
  const numbers = new Map();
  const byIdentity = new Map();
  for (const url of urls || []) {
    const identity = endpointIdentity(url, providers, overrides);
    if (!byIdentity.has(identity)) byIdentity.set(identity, byIdentity.size);
    numbers.set(url, byIdentity.get(identity));
  }
  return numbers;
}

module.exports = { endpointIdentity, distinctEndpoints, providerNumbers, catalogProviders };

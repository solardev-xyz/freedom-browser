/**
 * Tor proxy wiring for Electron sessions.
 *
 * Scope is `.onion`-only: `.onion` hostnames go through the local Arti SOCKS5
 * proxy and everything else connects directly, so clearnet and the
 * decentralized protocols (bzz/ipfs/ipns/rad) keep connecting directly.
 * `.onion` needs no custom scheme — it is an ordinary http(s) host that just
 * needs proxying, and SOCKS5 does remote DNS so the name resolves at Tor.
 *
 * Why not a PAC script (#1580): Chromium evaluates a PAC in a separate proxy
 * resolver process. Observed on Electron 45.8.1 on Linux (2026-12-23): every
 * request in a tab whose top frame is `bzz://`/`ipfs://`/`ipns://` (an http
 * iframe in such a tab included, a bzz iframe under an http tab not) is
 * rejected there (`Message ... rejected by interface
 * proxy_resolver.mojom.ProxyResolver`), and the mandatory PAC fails it with
 * ERR_MANDATORY_PROXY_CONFIGURATION_FAILED. With `--no-zygote` the same
 * request works, and the zygote is started without Electron's
 * `--standard-schemes`; so, it seems, the resolver forked from it cannot
 * decode the dweb top-frame site it is handed with each request. Upstream:
 * https://github.com/electron/electron/issues/53887. A fixed proxy with a
 * bypass list needs no resolver process.
 */

const log = require('./logger');

const ONION_PROXY_TEST_URL = 'https://freedom-proxy-check.onion/';

// The characters a canonical http(s)/ws(s) hostname ends in, in practice:
// Chromium lower-cases the host, and IDNs arrive as punycode. A host ending in
// anything else (an exotic character) matches no rule below and so goes to
// Tor, which is the safe side: it fails or works, but never leaks.
const HOST_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-_'.split('');
const ONION_SUFFIX = '.onion';

/**
 * Bypass rules that match every hostname *except* an onion one, so a fixed
 * SOCKS5 proxy ends up proxying `.onion` only.
 *
 * Chromium's bypass rules are hostname patterns with a `*` wildcard and no
 * negation, so "does not end in `.onion`" is spelled out as its complement:
 * one `*<tail>` rule per way a host can stop matching `.onion` while reading
 * it from the end (`*a`… for a last character other than `n`, `*an`… for a
 * second-to-last other than `o`, and so on up to `*xonion` for anything but
 * the dot). The proper suffixes of `onion` as whole hosts (`n`, `on`, `ion`,
 * `nion`) are listed exactly. Each of those also comes with one trailing dot,
 * since `example.com.` is the same host as `example.com`.
 *
 * Deliberately absent: any rule ending in a bare `.`. So `foo.onion.`,
 * `foo.onion..` and bare `onion` match nothing and go to Tor (#1248), and so
 * does a clearnet host with two or more trailing dots (harmless: it reaches
 * Tor, not the system resolver). IP literals cannot be onion names; IPv4
 * already ends in a digit, and `::/0` covers IPv6.
 *
 * @returns {string[]}
 */
function buildOnionBypassRules() {
  const rules = [];
  for (const trailing of ['', '.']) {
    for (let matched = 0; matched < ONION_SUFFIX.length; matched += 1) {
      const tail = ONION_SUFFIX.slice(ONION_SUFFIX.length - matched);
      const expected = ONION_SUFFIX[ONION_SUFFIX.length - 1 - matched];
      // A dot can only differ from the suffix once at least one letter of it
      // matched; a dot as the very last character is the trailing-dot case.
      const candidates = matched === 0 ? HOST_CHARS : [...HOST_CHARS, '.'];
      for (const char of candidates) {
        if (char !== expected) rules.push(`*${char}${tail}${trailing}`);
      }
    }
    for (const shortHost of ['n', 'on', 'ion', 'nion']) rules.push(`${shortHost}${trailing}`);
  }
  rules.push('::/0');
  return rules;
}

/**
 * The proxy config for a normal (or private) window's session while Tor runs:
 * `.onion` via Arti's SOCKS5 port, everything else DIRECT. SOCKS5 only (no
 * SOCKS4 fallback, no DIRECT fallback): SOCKS4 can't do remote DNS, and a
 * fallback would make Chromium resolve the `.onion` name locally — a DNS leak
 * and a guaranteed failure. Fail closed if the proxy is unreachable.
 *
 * @param {string} socksHostPort - e.g. '127.0.0.1:9150'
 */
function buildOnionProxyConfig(socksHostPort) {
  return {
    mode: 'fixed_servers',
    proxyRules: `socks5://${socksHostPort}`,
    proxyBypassRules: buildOnionBypassRules().join(','),
  };
}

async function logOnionProxyResolution(targetSession, socksHostPort) {
  if (!targetSession || typeof targetSession.resolveProxy !== 'function') {
    return;
  }

  try {
    const resolvedProxy = await targetSession.resolveProxy(ONION_PROXY_TEST_URL);
    if (String(resolvedProxy).includes(socksHostPort)) {
      log.info(`[tor-proxy] Chromium resolves .onion via ${resolvedProxy}`);
      return;
    }
    log.warn(
      `[tor-proxy] Chromium did not resolve .onion via SOCKS5 ${socksHostPort}: ${resolvedProxy || '(empty)'}`
    );
  } catch (err) {
    log.warn(`[tor-proxy] failed to verify .onion proxy resolution: ${err?.message || err}`);
  }
}

/**
 * Point a session at the Arti SOCKS proxy for `.onion` traffic only.
 *
 * @param {import('electron').Session} targetSession
 * @param {string} socksHostPort - e.g. '127.0.0.1:9150'
 * @returns {Promise<void>}
 */
async function applyOnionProxy(targetSession, socksHostPort) {
  if (!targetSession || typeof targetSession.setProxy !== 'function') {
    log.warn('[tor-proxy] session.setProxy unavailable — skipping proxy apply');
    return;
  }
  await targetSession.setProxy(buildOnionProxyConfig(socksHostPort));
  await targetSession.forceReloadProxyConfig?.();
  await targetSession.closeAllConnections?.();
  await logOnionProxyResolution(targetSession, socksHostPort);
  log.info(`[tor-proxy] .onion traffic routed via SOCKS5 ${socksHostPort}`);
}

/**
 * Restore direct connections (no proxy) on a session.
 *
 * @param {import('electron').Session} targetSession
 * @returns {Promise<void>}
 */
async function clearOnionProxy(targetSession) {
  if (!targetSession || typeof targetSession.setProxy !== 'function') {
    return;
  }
  await targetSession.setProxy({ mode: 'direct' });
  await targetSession.forceReloadProxyConfig?.();
  await targetSession.closeAllConnections?.();
  log.info('[tor-proxy] proxy cleared — connections are direct');
}

/**
 * The proxy config for a Tor window's session (#473): every request goes to
 * Arti's SOCKS5 port, with no PAC, no DIRECT and no fallback. SOCKS5 hands
 * the hostname to Tor, so nothing is looked up locally. `<-loopback>` takes
 * back Chromium's implicit loopback bypass: a page in a Tor window can't
 * reach this machine's own services (127.0.0.1, localhost, [::1]) either,
 * as in Tor Browser. When nothing listens on the port the request fails;
 * that is the point (fail closed).
 *
 * @param {string} socksHostPort - e.g. '127.0.0.1:9150'
 */
function buildTorWindowProxyConfig(socksHostPort) {
  return {
    mode: 'fixed_servers',
    proxyRules: `socks5://${socksHostPort}`,
    proxyBypassRules: '<-loopback>',
  };
}

/**
 * Point a Tor window's session at Arti for everything. Existing connections
 * are closed so none made before the apply carries on outside the new route.
 *
 * @param {import('electron').Session} targetSession
 * @param {string} socksHostPort
 */
async function applyTorWindowProxy(targetSession, socksHostPort) {
  if (!targetSession || typeof targetSession.setProxy !== 'function') {
    throw new Error('session.setProxy unavailable');
  }
  await targetSession.setProxy(buildTorWindowProxyConfig(socksHostPort));
  await targetSession.forceReloadProxyConfig?.();
  await targetSession.closeAllConnections?.();
  log.info(`[tor-proxy] Tor window: all traffic via SOCKS5 ${socksHostPort}`);
}

module.exports = {
  buildOnionBypassRules,
  buildOnionProxyConfig,
  applyOnionProxy,
  clearOnionProxy,
  buildTorWindowProxyConfig,
  applyTorWindowProxy,
};

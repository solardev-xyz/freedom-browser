jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const log = require('./logger');
const {
  buildOnionBypassRules,
  buildOnionProxyConfig,
  applyOnionProxy,
  clearOnionProxy,
} = require('./tor-proxy');

// Chromium's hostname bypass rule: `base::MatchPattern(host, pattern)`, where
// `*` matches any run of characters (none included) and everything else is
// literal. The rules use no `?`. `::/0` is an IP block: modelled here as
// matching IPv6 literals only, which real Electron confirms for the cases
// that matter (a hostname never, an IPv6 literal yes). The real Electron check of the same rules is
// src/main/__tests__/integration/tor-dweb-proxy.test.js.
function ruleMatches(rule, host) {
  if (rule === '::/0') return host.startsWith('[');
  const escaped = rule.replace(/[.+^${}()|[\]\\-]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(host);
}

function bypassed(host) {
  return buildOnionBypassRules().some((rule) => ruleMatches(rule, host));
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-_.';

function randomLabel(random, maxLength = 8) {
  let label = '';
  const length = 1 + Math.floor(random() * maxLength);
  for (let i = 0; i < length; i += 1) {
    label += ALPHABET[Math.floor(random() * ALPHABET.length)];
  }
  return label;
}

// Deterministic, so a failure names the same host on every run.
function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe('buildOnionProxyConfig (#1580)', () => {
  test('is a fixed SOCKS5 proxy with a bypass list, not a PAC script', () => {
    const config = buildOnionProxyConfig('127.0.0.1:9150');
    expect(config).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:9150',
      proxyBypassRules: buildOnionBypassRules().join(','),
    });
    // No PAC: Chromium evaluates one in a resolver process that cannot decode
    // a bzz/ipfs/ipns page's origin on Linux, failing every request it makes.
    expect(config).not.toHaveProperty('pacScript');
    expect(config.proxyRules).not.toMatch(/direct|socks4|;/i);
  });

  test('embeds the provided host:port', () => {
    expect(buildOnionProxyConfig('127.0.0.1:9999').proxyRules).toBe('socks5://127.0.0.1:9999');
  });

  test('no rule is empty, holds a comma, or takes back the loopback bypass', () => {
    for (const rule of buildOnionBypassRules()) {
      expect(rule).toMatch(/^[a-z0-9_.*:/-]+$/);
      expect(rule).not.toMatch(/^<.*>$/);
    }
  });

  test('no rule ends in a bare dot, so trailing-dot onion names stay on Tor (#1248)', () => {
    for (const rule of buildOnionBypassRules()) {
      expect(rule).not.toMatch(/(^|\*)\.$|\.\.$/);
    }
  });

  test('routes every .onion spelling through the SOCKS5 proxy', () => {
    const spellings = [
      'onion',
      'abc.onion',
      'sub.abc.onion',
      'a.b.c.onion',
      '.onion',
      'x-y_z.onion',
      'onion.onion',
      'expyuzz4wqqyqhjn.onion',
    ];
    for (const host of spellings) {
      for (const trailing of ['', '.', '..', '...']) {
        expect([host + trailing, bypassed(host + trailing)]).toEqual([host + trailing, false]);
      }
    }
  });

  test('no generated onion host is ever bypassed', () => {
    const random = seededRandom(1580);
    for (let i = 0; i < 20000; i += 1) {
      const labels = [];
      const count = Math.floor(random() * 3);
      for (let j = 0; j < count; j += 1) labels.push(randomLabel(random));
      const name = [...labels, 'onion'].join('.');
      const host = name + '.'.repeat(Math.floor(random() * 3));
      if (bypassed(host)) throw new Error(`onion host bypassed: ${host}`);
    }
  });

  test('every non-onion host with at most one trailing dot goes DIRECT', () => {
    const random = seededRandom(473);
    for (let i = 0; i < 20000; i += 1) {
      const labels = [];
      const count = 1 + Math.floor(random() * 3);
      for (let j = 0; j < count; j += 1) labels.push(randomLabel(random));
      const host = labels.join('.') + (random() < 0.3 ? '.' : '');
      // The same test the onion gate and the gateway transport apply.
      const name = host.replace(/\.+$/, '');
      const isOnion = name === 'onion' || name.endsWith('.onion');
      if (isOnion || host.endsWith('..') || host === '.' || host === '') continue;
      if (!bypassed(host)) throw new Error(`clearnet host not bypassed: ${host}`);
    }
  });

  test('ordinary hosts and IP literals go DIRECT', () => {
    for (const host of [
      'example.com',
      'example.com.',
      'api.coingecko.com',
      'onion.example.com',
      'xonion',
      'myonion',
      'onion.com',
      'n',
      'on',
      'ion',
      'nion',
      'xn--bcher-kva.example',
      'a_b.example',
      '65.109.31.252',
      '[2a01:4f9::2]',
    ]) {
      expect([host, bypassed(host)]).toEqual([host, true]);
    }
  });
});

describe('applyOnionProxy / clearOnionProxy', () => {
  test('applyOnionProxy sets the .onion-only fixed proxy on the session', async () => {
    const setProxy = jest.fn().mockResolvedValue(undefined);
    const forceReloadProxyConfig = jest.fn().mockResolvedValue(undefined);
    const closeAllConnections = jest.fn().mockResolvedValue(undefined);
    const resolveProxy = jest.fn().mockResolvedValue('SOCKS5 127.0.0.1:9150');
    await applyOnionProxy(
      { setProxy, forceReloadProxyConfig, closeAllConnections, resolveProxy },
      '127.0.0.1:9150'
    );
    expect(setProxy).toHaveBeenCalledTimes(1);
    expect(setProxy).toHaveBeenCalledWith(buildOnionProxyConfig('127.0.0.1:9150'));
    expect(forceReloadProxyConfig).toHaveBeenCalledTimes(1);
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
    expect(resolveProxy).toHaveBeenCalledWith('https://freedom-proxy-check.onion/');
    expect(log.info).toHaveBeenCalledWith(
      '[tor-proxy] Chromium resolves .onion via SOCKS5 127.0.0.1:9150'
    );
  });

  test('clearOnionProxy resets the session to direct', async () => {
    const setProxy = jest.fn().mockResolvedValue(undefined);
    const forceReloadProxyConfig = jest.fn().mockResolvedValue(undefined);
    const closeAllConnections = jest.fn().mockResolvedValue(undefined);
    await clearOnionProxy({ setProxy, forceReloadProxyConfig, closeAllConnections });
    expect(setProxy).toHaveBeenCalledWith({ mode: 'direct' });
    expect(forceReloadProxyConfig).toHaveBeenCalledTimes(1);
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
  });

  test('no-ops gracefully when session has no setProxy', async () => {
    await expect(applyOnionProxy(null, '127.0.0.1:9150')).resolves.toBeUndefined();
    await expect(clearOnionProxy({})).resolves.toBeUndefined();
  });
});

describe('Tor window proxy (#473)', () => {
  const { buildTorWindowProxyConfig, applyTorWindowProxy } = require('./tor-proxy');

  test('sends everything, loopback included, to SOCKS5 with no fallback', () => {
    expect(buildTorWindowProxyConfig('127.0.0.1:9150')).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:9150',
      proxyBypassRules: '<-loopback>',
    });
  });

  test('applies it and closes connections made before', async () => {
    const session = {
      setProxy: jest.fn().mockResolvedValue(undefined),
      forceReloadProxyConfig: jest.fn().mockResolvedValue(undefined),
      closeAllConnections: jest.fn().mockResolvedValue(undefined),
    };
    await applyTorWindowProxy(session, '127.0.0.1:9150');
    expect(session.setProxy).toHaveBeenCalledWith(buildTorWindowProxyConfig('127.0.0.1:9150'));
    expect(session.closeAllConnections).toHaveBeenCalled();
  });

  test('throws without a session, so the window is refused rather than opened unrouted', async () => {
    await expect(applyTorWindowProxy(null, '127.0.0.1:9150')).rejects.toThrow();
  });
});

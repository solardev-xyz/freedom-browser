/**
 * The network policy the profile's freedom-radicled process runs under
 * (freedom-core design 0008, "Network policy", "Modes"; plan B18), modelled
 * on ipfs-network.js: the `--network` argument the serve process is spawned
 * with, which `rad.hello` reports back. A process keeps its policy for its
 * life: a change is a new process (radicled-node.js).
 *
 * - **`direct`**, `{ mode: 'direct' }`, unless the profile routes Radicle
 *   through Tor.
 * - **`socks5`**, `{ mode: 'socks5', ip, port }`, when it does: Tor's SOCKS
 *   endpoint as tor-manager offers it to Radicle (an IP literal and a port,
 *   so reaching the proxy needs no DNS). Until tor-manager offers one (Tor
 *   starting, stopped or in error, or at an endpoint Radicle can't take),
 *   there is no policy: `current()` is null, nothing is spawned, and Radicle
 *   stays `starting`. Nothing falls back to `direct`.
 *
 * The SOCKS5 credentials, one set per remote node, are the service's own
 * (0008, "Modes", stream isolation per remote node): main passes none.
 *
 * Whether the profile routes Radicle through Tor is its "Route Radicle
 * through Tor" setting (`routeRadicleThroughTor`), off by default, and a
 * switch of its own, apart from IPFS's (0008, open question 9, decided): a
 * future "everything through Tor" mode would turn both on. When the setting
 * changes, its owner calls `changed()`.
 *
 * Tor's endpoint is watched only while someone listens and the profile
 * routes Radicle through Tor: a `direct` profile's policy can't change with
 * it, so tor-manager isn't asked (or loaded) for it.
 *
 * **The inventory mode** (0008, `rad.start`'s `inventory`) comes from here
 * too, as it is also fixed for a process's life: `announce`, Radicle's way,
 * unless the profile's "Don't announce what I seed" setting is on
 * (`announceRadicleSeeds: false`), when it is `none`. A change of it is a
 * change as the policy's is: its owner calls `changed()`, and the node's
 * process restarts with the new mode (radicled-node.js).
 */

const { samePolicy, supersedes, networkArg, reportsPolicy } = require('../ipfs/ipfs-network');

/** Whether `settings` route Radicle through Tor: the setting, exactly true. */
function routesRadicleThroughTor(settings) {
  return settings?.routeRadicleThroughTor === true;
}

/** Whether the node announces what it seeds under `settings`: unless
 * `announceRadicleSeeds` is exactly false ("Don't announce what I seed"
 * on). Anything else, as an unreadable setting, reads as announcing, which
 * is Radicle's default and the wording that says more. */
function announcesRadicleSeeds(settings) {
  return settings?.announceRadicleSeeds !== false;
}

/** `rad.start`'s `inventory` for whether the node announces what it seeds. */
function inventoryFor(announces) {
  return announces === false ? 'none' : 'announce';
}

class RadicleNetwork {
  /**
   * @param {object} [options]
   * @param {() => boolean} [options.routesThroughTor] - the profile's
   *   setting; false by default
   * @param {object} [options.tor] - tor-manager's `getRadicleSocksEndpoint`
   *   and `onRadicleSocksEndpointChange`
   * @param {() => boolean} [options.announcesSeeds] - the profile's "Don't
   *   announce what I seed", inverted: false only while it is on; true by
   *   default
   * @param {object} [options.log]
   */
  constructor({
    routesThroughTor = () => false,
    tor = null,
    announcesSeeds = () => true,
    log = null,
  } = {}) {
    this.routesThroughTor = routesThroughTor;
    this.announcesSeeds = announcesSeeds;
    this.tor = tor;
    this.log = log;
    this.listeners = new Set();
    this.stopWatchingTor = null;
  }

  /**
   * The policy now: `{ mode: 'direct' }`, `{ mode: 'socks5', ip, port }`,
   * or null while Radicle routes through Tor and Tor offers no endpoint.
   */
  current() {
    if (!this.routesThroughTor()) return { mode: 'direct' };
    const endpoint = this.tor?.getRadicleSocksEndpoint().endpoint;
    return endpoint ? { mode: 'socks5', ip: endpoint.ip, port: endpoint.port } : null;
  }

  /**
   * The inventory mode a process starts with now: `announce`, or `none`
   * while the profile doesn't announce what it seeds. A read that throws is
   * `announce`, as `announcesRadicleSeeds` reads anything but false.
   */
  inventory() {
    try {
      return inventoryFor(this.announcesSeeds());
    } catch {
      return 'announce';
    }
  }

  /**
   * Calls `listener` with `current()` each time the policy may have
   * changed: the setting, or Tor's endpoint, or the inventory setting. Each listener is called on
   * its own; one that throws is logged, and the others still hear it.
   * Returns the function that stops it.
   */
  subscribe(listener) {
    this.listeners.add(listener);
    this.watchTor();
    return () => {
      this.listeners.delete(listener);
      this.watchTor();
    };
  }

  /** Watches Tor's endpoint while someone listens and the profile routes
   * Radicle through Tor, and only then. */
  watchTor() {
    const wanted = Boolean(this.tor) && this.listeners.size > 0 && this.routesThroughTor();
    if (wanted && !this.stopWatchingTor) {
      this.stopWatchingTor = this.tor.onRadicleSocksEndpointChange(() => this.changed());
    } else if (!wanted && this.stopWatchingTor) {
      this.stopWatchingTor();
      this.stopWatchingTor = null;
    }
  }

  /** A setting changed (the route or the inventory), or Tor's endpoint
   * did: every listener hears. */
  changed() {
    this.watchTor();
    const policy = this.current();
    for (const listener of [...this.listeners]) {
      try {
        listener(policy);
      } catch (err) {
        this.log?.error?.('[Radicle] network policy listener failed:', err);
      }
    }
  }
}

/**
 * A source that is always `policy`, with the inventory `announce`: what a
 * node is given a fixed policy as (a plain `{ mode, … }`), or `direct` by
 * default. A source, one with `current()` and `subscribe()`, is itself; one
 * without `inventory()` announces.
 */
function policySource(network) {
  if (typeof network?.current === 'function' && typeof network?.subscribe === 'function') {
    return network;
  }
  const policy = Object.freeze({ ...(network ?? { mode: 'direct' }) });
  return Object.freeze({
    current: () => policy,
    subscribe: () => () => {},
    inventory: () => 'announce',
  });
}

module.exports = {
  RadicleNetwork,
  routesRadicleThroughTor,
  announcesRadicleSeeds,
  inventoryFor,
  policySource,
  samePolicy,
  supersedes,
  networkArg,
  reportsPolicy,
};

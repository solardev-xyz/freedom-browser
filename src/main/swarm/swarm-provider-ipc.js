/**
 * Swarm Provider: the wiring of window.swarm's subscriptions in main.
 *
 * The core is the only Swarm backend (freedom-core design 0015): every
 * window.swarm method reaches freedom-cored through main's dispatcher for
 * page requests (`page/page-swarm.js`, `page/page-swarm-core.js`). A
 * subscription the core opens (`shell.swarm_subscribe`, core/swarm-shell.js)
 * is held in main's subscription registry (subscription-registry.js) on a
 * node socket (messaging-service.js `openSubscriptionSocket`), bound to the
 * requesting document, and its messages go to that document
 * (`deliverToDocument`). `registerSwarmProviderIpc` configures the
 * registry: the socket, the delivery, the per-origin cap, the route test
 * (question 4) and its notices, and the ends a revoked grant or a changed
 * route bring.
 */

const { onRevoke } = require('./swarm-permissions');
const messagingService = require('./messaging-service');
const subscriptionRegistry = require('./subscription-registry');
const { registerSubscriptionRouteNotices } = require('./subscription-route-notices');
const { getAntApiUrl } = require('../service-registry');
const log = require('electron-log');

// The most subscriptions one origin may hold at once.
const MAX_SUBSCRIPTIONS_PER_ORIGIN = 32;

// A message's data, as the page-world provider reads it.
function subscriptionMessage(subscription, payload, receivedAt = Date.now()) {
  return {
    type: 'swarm_subscription',
    subscription: subscription.id,
    result: {
      kind: subscription.kind,
      key: subscription.key,
      data: payload.toString('base64'),
      encoding: 'base64',
      receivedAt,
    },
  };
}

// What may wait to be delivered for one page subscription through main:
// messages arrive as fast as the node sends them, while each delivery may
// wait on a DNS name's resolution. Past either bound the subscription is
// closed (delivery is best effort), and nothing more waits for it.
const PAGE_DELIVERY_LIMITS = Object.freeze({
  messages: 64,
  bytes: 256 * 1024,
});

// A history subscription's backlog (#1157): what its socket brought before
// it was established, which the registry held and hands over in one turn
// once it is, far faster than any page takes it. It waits on a bound of its
// own, ahead of what comes live: the registry's own hold, in messages and
// in bytes (as many messages of a chunk's size, which no PSS message
// passes), which the registry already enforced as each message arrived. So
// the whole backlog is delivered, and a backlog past it closes the
// subscription as a page that can't keep up does.
const PAGE_BACKLOG_LIMITS = Object.freeze({
  messages: subscriptionRegistry.MAX_HELD_HISTORY_MESSAGES,
  bytes: subscriptionRegistry.MAX_HELD_HISTORY_BYTES,
});

/**
 * A page's subscription through main (PRQ-7b) goes to its own document, in
 * the order its messages came, one at a time: main's `sendEvent` carries
 * the document's nonce, sends only while the document is current, and for a
 * name-keyed document resolves the name again first. Messages waiting
 * meanwhile are held as their raw payloads, bounded: a history
 * subscription's backlog (`backlog`) by PAGE_BACKLOG_LIMITS, the rest by
 * PAGE_DELIVERY_LIMITS, each counted apart; one past its bound closes the
 * subscription. One that can't be delivered (the document gone, the name
 * moved off its IPNS key) ends the subscription, and a subscription that
 * ends drops whatever still waits.
 */
function deliverToDocument(subscription, payload, { backlog = false } = {}) {
  if (subscription.closed) return;
  let outbox = subscription.outbox;
  if (!outbox) {
    outbox = {
      items: [],
      live: { messages: 0, bytes: 0 },
      backlog: { messages: 0, bytes: 0 },
      running: false,
    };
    subscription.outbox = outbox;
    subscription.onClosed = () => {
      outbox.items = [];
      outbox.live = { messages: 0, bytes: 0 };
      outbox.backlog = { messages: 0, bytes: 0 };
    };
  }
  const waiting = backlog ? outbox.backlog : outbox.live;
  const limits = backlog ? PAGE_BACKLOG_LIMITS : PAGE_DELIVERY_LIMITS;
  if (waiting.messages + 1 > limits.messages || waiting.bytes + payload.length > limits.bytes) {
    log.warn(
      `[SwarmProvider] subscription ${subscription.kind}:${subscription.key} closed: ${
        backlog ? 'its backlog is past its bound' : "its page can't keep up"
      }`
    );
    subscriptionRegistry.cancelById(subscription.id);
    return;
  }
  outbox.items.push({ payload, receivedAt: Date.now(), backlog });
  waiting.messages += 1;
  waiting.bytes += payload.length;
  if (!outbox.running) drainToDocument(subscription, outbox);
}

async function drainToDocument(subscription, outbox) {
  outbox.running = true;
  try {
    while (!subscription.closed && outbox.items.length > 0) {
      const { payload, receivedAt, backlog } = outbox.items.shift();
      const waiting = backlog ? outbox.backlog : outbox.live;
      waiting.messages -= 1;
      waiting.bytes -= payload.length;
      let outcome;
      try {
        outcome = await subscription.deliverTo(subscriptionMessage(subscription, payload, receivedAt));
      } catch {
        outcome = null;
      }
      if (!outcome?.ok) {
        subscriptionRegistry.cancelById(subscription.id);
        break;
      }
    }
  } finally {
    outbox.running = false;
  }
}

function registerSwarmProviderIpc() {
  const services = require('../service-registry');
  const notices = registerSubscriptionRouteNotices({
    checkRoute: (url) => subscriptionRegistry.checkRoute(url),
    nodeUrl: () => getAntApiUrl() || null,
  });
  subscriptionRegistry.configure({
    openSocket: messagingService.openSubscriptionSocket,
    deliver: deliverToDocument,
    maxSubscriptionsPerOrigin: MAX_SUBSCRIPTIONS_PER_ORIGIN,
    route: {
      nodeUrl: () => getAntApiUrl() || null,
      resolveProxy: (url) => require('electron').session.defaultSession.resolveProxy(url),
      torEndpoint: () => services.getService('tor')?.socks || null,
      // The bundled node's restart, the one clear its subscriptions wait through.
      restartingUrl: () => require('../ant-manager').restartingUrl(),
    },
    onRefused: notices.onRefused,
  });

  // Live messaging subscriptions must not outlive the origin's grant.
  onRevoke((origin) => subscriptionRegistry.cancelByOrigin(origin));

  // Nor a route that now goes through a proxy or Tor; and the line saying
  // so follows the route.
  services.onServiceChange((service) => {
    if (service !== 'ant' && service !== 'tor') return;
    subscriptionRegistry.recheckRoutes().catch((err) => {
      log.error('[SwarmProvider] subscription route check failed:', err.message);
    });
    notices.refresh().catch((err) => {
      log.error('[SwarmProvider] live messages line failed:', err.message);
    });
  });

  log.info('[SwarmProvider] Subscriptions wired');
}

module.exports = {
  registerSwarmProviderIpc,
  PAGE_DELIVERY_LIMITS,
  PAGE_BACKLOG_LIMITS,
  MAX_SUBSCRIPTIONS_PER_ORIGIN,
};

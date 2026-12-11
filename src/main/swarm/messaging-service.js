/**
 * Messaging Service: the subscribe WebSockets of window.swarm's messaging
 * (PSS and GSOC), opened by the subscription registry
 * (subscription-registry.js) for the core's `shell.swarm_subscribe`
 * (core/swarm-shell.js; freedom-core design 0015). The core is the only
 * Swarm backend: the sends and the GSOC derivation are the core's, and
 * main keeps only these sockets.
 *
 * The sockets are hand-rolled on the Node-native WebSocket (Electron main,
 * Node >= 22) because the Ant node signals "lurker slots full" via close
 * code 1013 (AGAIN) with a reason string, which must be told apart from a
 * transient network close.
 *
 * Subscription liveness policy (per messaging SWIP "MUST document"):
 * an established subscription that loses its socket reconnects with
 * exponential backoff (1s..30s) until cancelled — messages published
 * while disconnected are silently missed (best-effort delivery). A
 * refusal close (1013) before the subscription is established rejects
 * the subscribe call; after establishment it is retried like any other
 * close, since slots free up as other subscriptions close.
 *
 * Delivery is at-least-once and payload-transparent: every frame the node
 * pushes is relayed to the page as-is. We deliberately do NOT suppress
 * byte-identical payloads — at the wire level a redelivery and a genuine
 * repeat (an empty PSS keep-alive ping, a second "ok" in a GSOC chat) are
 * indistinguishable, so dropping one would silently swallow the other.
 * Applications that need exactly-once semantics carry their own message
 * id, as the messaging SWIP requires.
 */

const { getAntApiUrl } = require('../service-registry');
const log = require('electron-log');

// A subscription is "established" if the socket stays open this long —
// the node refuses (close 1013) quickly after the upgrade when the
// lurker pool is exhausted, and sends nothing on success.
const ESTABLISH_GRACE_MS = 500;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
// WS close code the Ant gateway uses for "lurker slots full, try later".
const WS_CLOSE_TRY_AGAIN = 1013;

function wsBaseUrl(nodeUrl = getAntApiUrl()) {
  if (!nodeUrl) throw new Error('Swarm node is not ready');
  return nodeUrl.replace(/^http/, 'ws').replace(/\/$/, '');
}

function toPayloadBuffer(wsData) {
  if (wsData instanceof ArrayBuffer) return Buffer.from(wsData);
  if (Buffer.isBuffer(wsData) || wsData instanceof Uint8Array) return Buffer.from(wsData);
  return Buffer.from(String(wsData), 'utf-8');
}

/**
 * Open a long-lived subscription socket to the node.
 *
 * @param {{ kind: 'gsoc'|'pss', key: string, url?: string }} target - `key`
 *   is the 64-hex GSOC/SOC address (gsoc) or the 64-hex hashed topic (pss);
 *   `url` the node's API URL to dial, the one the registry's route test
 *   passed (freedom-core design 0015, question 4), else the node's now.
 * @param {{ onMessage: (payload: Buffer) => void, beforeReconnect?: () => Promise<boolean> }} handlers -
 *   with `beforeReconnect`, each reconnect waits for it, and the socket
 *   dials again only when it resolves true; `'later'` asks again after the
 *   next backoff, dialling nothing (the bundled node restarts); anything
 *   else stops it for good (the registry ended its subscriptions: the route
 *   test refused, or the node is no longer the configured one)
 * @returns {{ established: Promise<void>, cancel: () => void }}
 */
function openSubscriptionSocket(
  { kind, key, url: nodeUrl, history = false },
  { onMessage, beforeReconnect = null }
) {
  // `history` (pss only, #1157) asks the node to sweep its recent mailbox
  // backlog when the socket opens, so messages sent while nobody listened
  // arrive too. A reconnect sweeps again, which recovers what the outage
  // missed and can deliver some messages twice.
  const path =
    kind === 'gsoc'
      ? `/gsoc/subscribe/${key}`
      : `/pss/subscribe/${key}${history ? '?history=true' : ''}`;
  const url = `${wsBaseUrl(nodeUrl || undefined)}${path}`;

  let cancelled = false;
  let ws = null;
  let reconnectTimer = null;
  let reconnectDelay = RECONNECT_BASE_DELAY_MS;

  let resolveEstablished;
  let rejectEstablished;
  const established = new Promise((resolve, reject) => {
    resolveEstablished = resolve;
    rejectEstablished = reject;
  });
  // Teardown paths (cancel, page close) reject this promise with nobody
  // awaiting it — that must not surface as an unhandled rejection.
  established.catch(() => {});
  let isEstablished = false;

  const connect = () => {
    if (cancelled) return;
    // Node-native WHATWG WebSocket (Electron main >= Node 22). It answers
    // the node's keep-alive pings automatically.
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let graceTimer = null;

    ws.onopen = () => {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        reconnectDelay = RECONNECT_BASE_DELAY_MS;
        if (!isEstablished) {
          isEstablished = true;
          resolveEstablished();
        }
      }, ESTABLISH_GRACE_MS);
    };

    ws.onmessage = (event) => {
      const payload = toPayloadBuffer(event.data);
      try {
        onMessage(payload);
      } catch (err) {
        log.error(`[MessagingService] Subscription message handler failed: ${err.message}`);
      }
    };

    // 'close' always follows 'error'; reconnect/reject logic lives there.
    ws.onerror = () => {};

    ws.onclose = (event) => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (cancelled) return;

      const { code, reason } = event;
      if (!isEstablished && code === WS_CLOSE_TRY_AGAIN) {
        // Node refused the subscription (lurker pool exhausted).
        const err = new Error(reason || 'Node subscription limit reached');
        err.reason = 'node_subscription_limit';
        rejectEstablished(err);
        cancelled = true;
        return;
      }

      // Transient close (node restart, network) — reconnect with backoff.
      // Pre-establishment this also covers "node not reachable yet": the
      // establish promise stays pending until provider-ipc's own timeout.
      log.warn(
        `[MessagingService] Subscription socket closed (${kind}:${key}, code=${code}${reason ? `, ${reason}` : ''}); reconnecting in ${reconnectDelay}ms`
      );
      retry();
    };
  };

  // The next reconnect, after the backoff.
  const retry = () => {
    reconnectTimer = setTimeout(reconnect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_DELAY_MS);
  };
  // Each reconnect asks `beforeReconnect` first, when there is one: a yes
  // dials, `'later'` dials nothing and asks again after the next backoff,
  // and a no (or its failure) stops the socket for good.
  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    if (!isEstablished) {
      const err = new Error('Subscription cancelled');
      err.reason = 'cancelled';
      rejectEstablished(err);
    }
  };
  const reconnect = () => {
    reconnectTimer = null;
    if (typeof beforeReconnect !== 'function') {
      connect();
      return;
    }
    Promise.resolve()
      .then(beforeReconnect)
      .then(
        (go) => {
          if (go === true) connect();
          else if (go === 'later' && !cancelled) retry();
          else stop();
        },
        () => stop()
      );
  };

  connect();

  return {
    established,
    cancel: () => {
      cancelled = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (!isEstablished) {
        const err = new Error('Subscription cancelled');
        err.reason = 'cancelled';
        rejectEstablished(err);
      }
      if (ws && ws.readyState !== 3 /* CLOSED */) {
        try {
          ws.close(1000);
        } catch {
          // already closing
        }
      }
    },
  };
}

module.exports = {
  openSubscriptionSocket,
};

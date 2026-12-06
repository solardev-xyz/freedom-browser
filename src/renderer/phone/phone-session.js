/**
 * The phone panel's session broker (freedom-core design 0012, "The phone
 * panel (PHN-3)").
 *
 * Main relays each phone job to the window's phone panel, a document main
 * owns (src/main/wallet/remote/phone-panel.js, bridge.js); this module runs
 * them: it hosts an openlv session per job (P2P, end-to-end encrypted — the
 * signaling relay only sees ciphertext), hands the session's URI to main to
 * draw as a QR (`qr`, in phone-view.js), tunnels the wallet JSON-RPC
 * request to the phone, and answers main with the phone's answer. Main and
 * the identity core check every answer: nothing here is trusted with more
 * than transporting bytes. The chrome never sees a job, its request, its
 * answer or its session's URI.
 *
 * One session per job (per-request QR): no session secrets outlive the
 * request. The view (phone-view.js) subscribes via onJobEvent to render QR /
 * waiting / error states for the job main shows, and calls cancelJob or
 * retryJob from the panel's buttons.
 *
 * A payment (eth_sendTransaction) is signed and broadcast by the phone
 * itself. Once its request has gone to the phone, no new code is minted
 * for it: a second session would ask the phone to pay again while the
 * first request may still be approved. Main must allow the request first
 * (`requestSent`, answered): it marks a live job as possibly sent, so that
 * a lost answer from then on is reported as unknown, never as failed
 * (freedom-core design 0005, "Retrying an intent"), and refuses a job it
 * has already given up on, which then sends nothing.
 *
 * Main's connect job (`kind: 'connect'`, the phone's `eth_requestAccounts`
 * for the chrome's connect call) runs here the same way.
 */

// How long a probed relay is trusted before re-probing. Short: a relay
// can die between sessions, and the probe is one WebSocket handshake.
const RELAY_CACHE_MS = 60_000;

/** One WebSocket handshake as a reachability check. */
function probeRelay(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let socket;
    const timer = setTimeout(() => {
      try { socket?.close(); } catch { /* already dead */ }
      resolve(false);
    }, timeoutMs);
    try {
      socket = new WebSocket(url, ['mqtt']);
    } catch {
      clearTimeout(timer);
      resolve(false);
      return;
    }
    socket.onopen = () => {
      clearTimeout(timer);
      socket.close();
      resolve(true);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
  });
}

// The openlv SDK (80 KiB vendor bundle), loaded once the first job arrives.
let vendorPromise = null;
const loadVendorOpenlv = () => (vendorPromise ??= import('../vendor/openlv.esm.js'));

/** The one method whose request makes the phone pay: it broadcasts itself. */
export const PAYMENT_METHOD = 'eth_sendTransaction';

/** A payment whose request may be on the phone: no new code for it. */
const paymentWithPhone = (entry) => entry.method === PAYMENT_METHOD && entry.requestSent;

/** Main's check that the phone holds an account (#1078; main's account-proof.js). */
export const ACCOUNT_CHECK_PURPOSE = 'account-check';

/**
 * User-facing status line per job-event phase. Keys are the phases this
 * module emits; phases without an entry keep the previous status.
 */
export const PHASE_STATUS_TEXT = {
  signaling: 'Waiting for your phone…',
  ready: 'Waiting for your phone…',
  linking: 'Phone found — connecting…',
  connected: 'Connected — confirm on your phone…',
  'switching-chain': 'Connected — approve the network switch on your phone…',
  'awaiting-approval': 'Connected — confirm on your phone…',
};

/**
 * Wait for the peer-to-peer link, or fail when the session gives up.
 *
 * openlv 0.2.0 dropped `waitForLink()` in favour of observables, and
 * `until()` only ever resolves — so the DISCONNECTED terminal state
 * (signaling error, no common transport, or the SDK's own transport
 * link deadline) has to be turned back into a rejection here, otherwise
 * a failed pairing would hang until main's job timeout.
 */
async function waitForLink(session) {
  const status = await session.status.until(
    (value) => value === 'connected' || value === 'disconnected',
  );
  if (status === 'disconnected') {
    throw new Error(session.error?.get() || 'Session failed to connect');
  }
}

/** Wallet SDKs answer `{result}` / `{error:{code,message}}` envelopes; tolerate bare values. */
function unwrapResponse(payload) {
  if (payload && typeof payload === 'object') {
    if (payload.error) return { error: payload.error };
    if ('result' in payload) return { result: payload.result };
  }
  return { result: payload };
}

/**
 * @param {Object} deps
 * @param {Object} [deps.openlv] - openlv SDK surface (injectable for tests; lazy vendor load otherwise)
 * @param {typeof window.phonePanel} [deps.host] - the panel's preload bridge to main
 */
export function createPhoneSessionBroker({ openlv = null, host = globalThis.window?.phonePanel } = {}) {
  /** jobId → { session, settled, respond, … } */
  const jobs = new Map();
  const listeners = new Set();
  const disposers = [];

  function emit(event) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('[PhoneSession] job listener failed:', err);
      }
    }
  }

  /** Settle a job exactly once: deliver the outcome (unless silent) and tear down. */
  function settle(jobId, payload) {
    const job = jobs.get(jobId);
    if (!job || job.settled) return false;
    job.settled = true;
    if (payload) {
      job.respond(payload);
    }
    teardown(jobId);
    return true;
  }

  function teardown(jobId) {
    const job = jobs.get(jobId);
    if (!job) return;
    jobs.delete(jobId);
    job.settled = true; // an attempt still in createSession must go stale
    job.abortAttempt?.(new Error('Session closed'));
    job.unsubscribeStatus?.();
    job.unsubscribeStatus = null;
    if (job.session) {
      Promise.resolve(job.session.close()).catch((err) => {
        console.warn('[PhoneSession] session close failed:', err.message);
      });
    }
  }

  // The phone should never initiate requests toward the browser in this
  // flow; answer like the reference provider does so openlv-SDK wallets
  // get a proper JSON-RPC error instead of a hang.
  const onIncomingMessage = async () => ({ error: { code: -32601, message: 'Method not found' } });

  /**
   * Put the phone's wallet on the job's chain before the real request:
   * in-app wallet sessions default to Ethereum mainnet no matter what
   * the user selected in the wallet. Unknown chain (4902) → offer to
   * add it (EIP-3085) when we have public RPC endpoints to describe it
   * with, then switch again.
   *
   * @returns {{error?: {code?: number, message?: string}}}
   */
  async function ensureChain(session, chain) {
    const switchChain = async () =>
      unwrapResponse(
        await session.send({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: chain.chainId }],
        }),
      );

    const first = await switchChain();
    if (!first.error) return {};
    if (first.error.code !== 4902 || !chain.rpcUrls) return { error: first.error };

    const added = unwrapResponse(
      await session.send({ method: 'wallet_addEthereumChain', params: [chain] }),
    );
    if (added.error) return { error: added.error };

    // EIP-3085 wallets MAY switch on add; make it explicit either way.
    return switchChain();
  }

  // Probed-relay cache: {signaling, at, from}
  let cachedRelay = null;

  /**
   * The signaling relay for a new session, from main's list (`relays`):
   * its one relay when it names one (an override), else the first reachable
   * of them, cached briefly (public brokers go down routinely).
   */
  async function resolveSignaling(relays) {
    const list = Array.isArray(relays) ? relays.filter((url) => typeof url === 'string') : [];
    if (list.length === 0) throw new Error('No signaling relay configured');
    if (list.length === 1) return { p: 'mqtt', s: list[0] };
    const key = list.join(' ');
    if (cachedRelay && cachedRelay.from === key && Date.now() - cachedRelay.at < RELAY_CACHE_MS) {
      return cachedRelay.signaling;
    }
    for (const url of list) {
      if (await probeRelay(url)) {
        cachedRelay = { signaling: { p: 'mqtt', s: url }, at: Date.now(), from: key };
        return cachedRelay.signaling;
      }
    }
    throw new Error('No signaling relay reachable — check your internet connection and try again');
  }

  /**
   * Typed-data signature belonging to the user's own Safe (an owner
   * co-signing) — 'safe' for a SafeTx, 'safe-message' for the EIP-1271
   * SafeMessage wrap, null for ordinary dApp requests.
   */
  function safeSignatureContext(method, params) {
    if (method !== 'eth_signTypedData_v4') return null;
    try {
      const { primaryType } = JSON.parse(params[1]);
      if (primaryType === 'SafeTx') return 'safe';
      if (primaryType === 'SafeMessage') return 'safe-message';
      return null;
    } catch {
      return null;
    }
  }

  /**
   * What a job is for, as the panel words it: connecting a phone, main's
   * check that the phone holds an account (#1078), a co-signature for the
   * user's own Safe, or a dApp's request.
   */
  function jobContext(kind, purpose, method, params) {
    if (kind === 'connect') return 'connect';
    if (purpose === ACCOUNT_CHECK_PURPOSE) return ACCOUNT_CHECK_PURPOSE;
    return safeSignatureContext(method, params) || 'dapp';
  }

  /** Host a session for one of main's jobs and answer main with its outcome. */
  async function runJob({ jobId, kind, method, params, chain, purpose, relays }) {
    if (typeof jobId !== 'string' || jobs.has(jobId)) return;
    const jobKind = kind === 'connect' ? 'connect' : 'signing';
    const entry = {
      jobId, method, params, chain, kind: jobKind, purpose, relays,
      context: jobContext(jobKind, purpose, method, params),
      respond: (payload) => host.respond({ jobId, ...payload }),
      session: null, settled: false, attempt: 0, unsubscribeStatus: null,
      requestSent: false,
    };
    jobs.set(jobId, entry);
    emit({ jobId, kind: jobKind, phase: 'job', method, context: entry.context });
    await runAttempt(entry);
  }

  /**
   * One session attempt for a job. retryJob supersedes the running
   * attempt with a fresh one (new QR); a superseded attempt must neither
   * settle the job nor emit UI events, hence the staleness guard.
   */
  async function runAttempt(entry) {
    const { jobId, method, params, chain, kind, relays } = entry;
    const attempt = ++entry.attempt;
    const stale = () => entry.settled || entry.attempt !== attempt;

    // The SDK's send() only gives up on its own (long) response timeout;
    // when this attempt is cancelled or superseded we bail out of the
    // await immediately instead of parking the frame on a dead session.
    let abortAttempt;
    const aborted = new Promise((_, reject) => {
      abortAttempt = reject;
    });
    aborted.catch(() => {}); // rejection is consumed via race, or not at all
    entry.abortAttempt = abortAttempt;

    try {
      const sdk = openlv || (await loadVendorOpenlv());
      const relay = await resolveSignaling(relays);
      if (stale()) return;
      // Since 0.2.0 the signaling layer is not passed in: createSession
      // loads the backend named by the relay's `p` (always 'mqtt' here).
      const session = await sdk.createSession(
        relay,
        [sdk.webrtc()],
        onIncomingMessage,
      );
      if (stale()) {
        // Cancelled/aborted/superseded while the session was being created.
        Promise.resolve(session.close()).catch(() => {});
        return;
      }
      entry.session = session;

      // The URI carries the session's secret: it goes only to main, which
      // draws the code (phone-view.js).
      const uri = sdk.encodeConnectionURL(session.getHandshakeParameters());
      emit({ jobId, kind, phase: 'qr', method, context: entry.context, uri, attempt });

      // Status is an observable since 0.2.0 (subscribe replays the
      // current value, so no state can slip past between create and
      // subscribe). The values are the same strings the old
      // `state_change` event carried, which is what PHASE_STATUS_TEXT
      // keys off.
      entry.unsubscribeStatus = session.status.subscribe((status) => {
        if (!stale() && status) {
          emit({ jobId, kind, phase: status, method });
        }
      });

      await session.connect();
      await Promise.race([waitForLink(session), aborted]);
      if (stale()) return;

      if (chain) {
        emit({ jobId, kind, phase: 'switching-chain', method });
        const switched = await Promise.race([ensureChain(session, chain), aborted]);
        if (stale()) return;
        if (switched.error) {
          emit({ jobId, kind, phase: 'error', method, error: switched.error });
          settle(jobId, {
            attempt,
            error: { rpcCode: switched.error.code, message: switched.error.message },
          });
          return;
        }
      }

      // Ask main before the request goes. Main marks the job as possibly
      // sent and says yes, or says no for a job it has already given up on
      // (its timeout). Only after a yes, and if this attempt is still the
      // current one, does the request go: from then on a payment's lost
      // answer is unknown, never failed. No new code is offered from here.
      entry.requestSent = true;
      if (kind === 'signing') {
        const admitted = await Promise.race([host.requestSent(jobId), aborted]);
        if (stale()) return;
        if (!admitted?.allowed) {
          // Main has given up on the job: nothing goes to the phone.
          if (settle(jobId)) emit({ jobId, kind, phase: 'aborted', method });
          return;
        }
      }
      emit({ jobId, kind, phase: 'awaiting-approval', method });
      const { result, error } = unwrapResponse(
        await Promise.race([session.send({ method, params }), aborted]),
      );
      if (stale()) return;

      if (error) {
        emit({ jobId, kind, phase: 'error', method, error });
        // rpcCode: main maps EIP-1193 codes (4001 …) to REMOTE_* there,
        // where the error registry lives.
        settle(jobId, { attempt, error: { rpcCode: error.code, message: error.message } });
      } else {
        emit({ jobId, kind, phase: 'done', method });
        settle(jobId, { attempt, result });
      }
    } catch (err) {
      if (stale()) return; // failures of a torn-down session are noise
      console.error('[PhoneSession] job failed:', err);
      // Non-Error rejections (SDK internals) must not collapse into the
      // generic registry text — surface what actually happened.
      const message = err?.message || String(err);
      emit({ jobId, kind, phase: 'error', method, error: { message } });
      settle(jobId, { attempt, error: { code: 'REMOTE_UNKNOWN', message } });
    }
  }

  return {
    /** Start listening for main's jobs. */
    start() {
      disposers.push(host.onJob((job) => runJob(job)));
      disposers.push(
        host.onAbort(({ jobId } = {}) => {
          // Main already ended the job (timeout, cancel) — settle silently.
          const kind = jobs.get(jobId)?.kind;
          if (settle(jobId)) {
            emit({ jobId, kind, phase: 'aborted' });
          }
        }),
      );
    },

    stop() {
      while (disposers.length) {
        const dispose = disposers.pop();
        if (typeof dispose === 'function') dispose();
      }
      for (const jobId of [...jobs.keys()]) teardown(jobId);
    },

    /** The user cancelled the job from the panel — tell main and drop the session. */
    cancelJob(jobId) {
      const kind = jobs.get(jobId)?.kind;
      if (settle(jobId, { error: { code: 'REMOTE_USER_CANCELLED' } })) {
        emit({ jobId, kind, phase: 'cancelled' });
      }
    },

    /**
     * Abandon the current session and mint a fresh QR for the same job
     * (e.g. the phone failed to connect, or the QR sat unscanned too
     * long for the user's comfort). The job keeps its place in the panel.
     * No-op for settled/unknown jobs, and for a payment whose request
     * already went to the phone: a new code would ask the phone to pay a
     * second time.
     *
     * @returns {boolean} whether a new code is being minted
     */
    retryJob(jobId) {
      const entry = jobs.get(jobId);
      if (!entry || entry.settled) return false;
      if (paymentWithPhone(entry)) return false;
      const oldSession = entry.session;
      entry.session = null;
      entry.abortAttempt?.(new Error('Superseded by a new code'));
      entry.unsubscribeStatus?.();
      entry.unsubscribeStatus = null;
      if (oldSession) {
        Promise.resolve(oldSession.close()).catch(() => {});
      }
      runAttempt(entry);
      return true;
    },

    /** Whether job `jobId` is open, its kind, method and context. */
    jobInfo(jobId) {
      const entry = jobs.get(jobId);
      return entry
        ? { kind: entry.kind, method: entry.method, context: entry.context, requestSent: entry.requestSent }
        : null;
    },

    /** Subscribe to job lifecycle events; returns a disposer. */
    onJobEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

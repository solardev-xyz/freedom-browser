/**
 * ERC-8244 contract-hosted application protocol.
 *
 * Freedom maps `web3://<contract>.eip155-<chainId>/` to a read-only `eth_call` of
 * `html()` (`0x33c34ac3`). The returned UTF-8 document is served as the
 * top-level response under the contract-and-chain-scoped `web3:` origin.
 * Network access from the document is denied by response policy; Ethereum
 * reads and signing continue through Freedom's existing EIP-1193 bridge.
 *
 * The read is the core's `chain.html` (freedom-core design 0006): the core
 * makes the call, decodes and caps the document, hashes it and classifies
 * its trust; the handler keeps the approvals, the interstitial and the
 * response, and an aborted navigation cancels the read (`web3-cancel`).
 */

const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const { ethers } = require('ethers');
const log = require('../logger');
const chainData = require('../networks/chain-data');
const networkRegistry = require('../networks/network-registry');
const { failureOf } = require('../core/chain-driver');
const { getPermissionKey } = require('../../shared/origin-utils');
const { registerWebRequestHandler } = require('../webrequest-dispatcher');
const { runWithPrivateLogContext, redactUrlForLog } = require('../private/private-log-context');

const PROVENANCE_HEADER = 'X-Freedom-Onchain-App-Provenance';
const GATE_HEADER = 'X-Freedom-Onchain-App-Gate';
const APPROVAL_HEADER = 'X-Freedom-Onchain-App-Approval';
const DEFAULT_CHAIN_ID = 1;
const REQUEST_TIMEOUT_MS = 30_000;
const PENDING_DOCUMENT_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_DOCUMENTS = 8;
const MAX_APPROVED_DOCUMENTS = 1024;
const ETHEREUM_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
// The core's error for a document over its 8 MiB limit (design 0006,
// `chain.html`, Errors): the one failure answered 413.
const TOO_LARGE_CODE = 'ONCHAIN_APP_TOO_LARGE';
const provenanceByWebContentsId = new Map();
const observedWebContentsIds = new Set();
const ONCHAIN_INTERSTITIAL_URL = pathToFileURL(
  path.join(__dirname, '../../renderer/pages/onchain-unverified.html')
).toString();

const ONCHAIN_APP_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  // Preserve the contract+chain `web3:` origin for app-local storage while
  // keeping navigation/popups and every unlisted sandbox capability denied.
  // This cannot expose host storage: every contract and chain has a distinct
  // custom-scheme origin, inside a context-isolated webview.
  'sandbox allow-scripts allow-same-origin allow-forms allow-modals allow-downloads',
].join('; ');

const ONCHAIN_APP_PERMISSIONS_POLICY = [
  'accelerometer=()',
  'camera=()',
  'display-capture=()',
  'geolocation=()',
  'gyroscope=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'publickey-credentials-create=()',
  'publickey-credentials-get=()',
  'usb=()',
].join(', ');

function parseOnchainAppUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const canonicalMatch = raw.match(
    /^web3:\/\/(0x[0-9a-f]{40})\.eip155-([0-9]+)(?:[/?#]|$)/i
  );
  // Also accept the typed shorthand at this boundary for testability and
  // defensive compatibility. Renderer navigation always loads the canonical
  // hostname-safe form before Chromium creates the request.
  const friendlyMatch = raw.match(
    /^web3:\/\/(0x[0-9a-f]{40})(?::([0-9]+))?(?:[/?#]|$)/i
  );
  const match = canonicalMatch || friendlyMatch;
  if (!match || !ETHEREUM_ADDRESS_RE.test(match[1])) return null;

  const chainId = Number(match[2] || DEFAULT_CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;

  return {
    address: ethers.getAddress(match[1]),
    chainId,
  };
}

function textResponse(status, message, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function buildOnchainProvenance(htmlHash, app, chainResult = {}) {
  const network = networkRegistry.getNetwork(app.chainId);
  return {
    version: 1,
    chainId: app.chainId,
    network: network?.name || `Chain ${app.chainId}`,
    contract: app.address,
    htmlHash,
    trust: chainResult.trust || {
      level: chainResult.verified === true ? 'verified' : 'unverified',
      method: chainResult.source || 'direct',
      block: null,
      agreed: [],
      dissented: [],
      queried: [],
    },
  };
}

function documentApprovalKey(app, htmlHash) {
  return `${app.chainId}:${app.address.toLowerCase()}:${htmlHash.toLowerCase()}`;
}

function createOnchainAppTrustState({
  now = () => Date.now(),
  createToken = () => crypto.randomBytes(32).toString('base64url'),
} = {}) {
  const pendingDocuments = new Map();
  const approvedDocuments = new Set();

  const prunePending = () => {
    const currentTime = now();
    for (const [token, candidate] of pendingDocuments) {
      if (candidate.expiresAt <= currentTime) pendingDocuments.delete(token);
    }
    while (pendingDocuments.size >= MAX_PENDING_DOCUMENTS) {
      pendingDocuments.delete(pendingDocuments.keys().next().value);
    }
  };

  return {
    isApproved(app, htmlHash) {
      return approvedDocuments.has(documentApprovalKey(app, htmlHash));
    },

    stage(candidate) {
      prunePending();
      const token = createToken();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token) || pendingDocuments.has(token)) {
        throw new Error('failed to create a unique onchain app approval token');
      }
      pendingDocuments.set(token, {
        ...candidate,
        expiresAt: now() + PENDING_DOCUMENT_TTL_MS,
      });
      return token;
    },

    consume(token, requestUrl, app) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const candidate = pendingDocuments.get(token);
      pendingDocuments.delete(token);
      if (
        !candidate ||
        candidate.expiresAt <= now() ||
        candidate.requestUrl !== documentUrl(requestUrl) ||
        candidate.app.chainId !== app.chainId ||
        candidate.app.address !== app.address
      ) {
        return null;
      }

      const approvalKey = documentApprovalKey(app, candidate.provenance.htmlHash);
      if (!approvedDocuments.has(approvalKey) && approvedDocuments.size >= MAX_APPROVED_DOCUMENTS) {
        approvedDocuments.delete(approvedDocuments.values().next().value);
      }
      approvedDocuments.add(approvalKey);
      return candidate;
    },
  };
}

const standaloneTrustState = createOnchainAppTrustState();

function encodeOnchainProvenance(provenance) {
  return Buffer.from(JSON.stringify(provenance), 'utf8').toString('base64url');
}

function decodeOnchainProvenance(value) {
  if (typeof value !== 'string' || !value || value.length > 16_384) return null;
  try {
    const provenance = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      provenance?.version !== 1 ||
      !Number.isSafeInteger(provenance.chainId) ||
      provenance.chainId <= 0 ||
      !ETHEREUM_ADDRESS_RE.test(provenance.contract) ||
      !/^0x[0-9a-f]{64}$/i.test(provenance.htmlHash) ||
      !provenance.trust?.level
    ) {
      return null;
    }
    return provenance;
  } catch {
    return null;
  }
}

function htmlResponse(html, app, provenance, chainResult, method) {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': ONCHAIN_APP_CSP,
    'Permissions-Policy': ONCHAIN_APP_PERMISSIONS_POLICY,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Freedom-Onchain-App-Chain-Id': String(app.chainId),
    'X-Freedom-Onchain-App-Contract': app.address,
    'X-Freedom-Onchain-App-Source': chainResult.source || 'unknown',
    'X-Freedom-Onchain-App-Verified': chainResult.verified === true ? 'true' : 'false',
    [PROVENANCE_HEADER]: encodeOnchainProvenance(provenance),
  };
  return new Response(method === 'HEAD' ? null : html, { status: 200, headers });
}

function requestHeader(request, name) {
  if (request?.headers?.get) return request.headers.get(name);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request?.headers || {})) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

function trustEndpoint(trust = {}) {
  return trust.agreed?.[0] || trust.prover || trust.queried?.[0] || trust.method || 'unknown';
}

// How far an `untrusted` document got toward the quorum, as the trust
// popover counts it (navigation-utils.js `unverifiedAgreement`): how many
// public RPCs agreed on it, and the M they fell short of when the trust says.
// It is not always one: a quorum round that missed hands Direct its
// lowest-index member's answer with the round's evidence, the members that
// agreed with it and `{ k, m, achieved: false }` (freedom-core design 0005,
// "Quorum" and "Direct"; fc-chain `direct_trust`).
function unverifiedAgreement(trust = {}) {
  const agreed = Array.isArray(trust.agreed) ? trust.agreed.length : 0;
  const m = Number(trust.quorum?.m);
  return { agreed, required: Number.isInteger(m) && m > agreed ? m : null };
}

function hasTrustConflict(trust = {}) {
  return Array.isArray(trust.dissented) && trust.dissented.length > 0;
}

// `conflict` is the core's class (design 0006, `chain.html`); without it, as
// before, the trust's own dissenters decide. The core counts dissenters by
// endpoint reference, so a conflict may name none that parse as hosts
// (deviation `web3-dissent`): it is still a conflict, with no token.
//
// The page says one public RPC endpoint answered unless it is told how many
// agreed: two or more, too few to verify the document, give `agreed` and,
// when the trust names the M, `required` (`unverifiedAgreement`).
function buildOnchainInterstitialUrl({
  app,
  provenance,
  requestUrl,
  token = null,
  conflict = hasTrustConflict(provenance.trust || {}),
}) {
  const url = new URL(ONCHAIN_INTERSTITIAL_URL);
  const trust = provenance.trust || {};
  url.searchParams.set('target', documentUrl(requestUrl));
  url.searchParams.set('network', provenance.network);
  url.searchParams.set('chain', String(app.chainId));
  url.searchParams.set('contract', app.address);
  url.searchParams.set('hash', provenance.htmlHash);
  url.searchParams.set('source', trustEndpoint(trust));
  if (token) url.searchParams.set('token', token);
  if (conflict) {
    url.searchParams.set('conflict', '1');
    url.searchParams.set(
      'dissented',
      Array.isArray(trust.dissented) ? trust.dissented.join(', ') : ''
    );
  } else {
    const { agreed, required } = unverifiedAgreement(trust);
    if (agreed >= 2) {
      url.searchParams.set('agreed', String(agreed));
      if (required !== null) url.searchParams.set('required', String(required));
    }
  }
  return url.toString();
}

function encodeGateUrl(location) {
  return Buffer.from(location, 'utf8').toString('base64url');
}

function decodeGateUrl(value, requestUrl) {
  if (typeof value !== 'string' || !value || value.length > 16_384) return null;
  try {
    const location = Buffer.from(value, 'base64url').toString('utf8');
    const url = new URL(location);
    const expected = new URL(ONCHAIN_INTERSTITIAL_URL);
    if (url.protocol !== 'file:' || url.pathname !== expected.pathname) return null;

    const target = url.searchParams.get('target');
    const app = parseOnchainAppUrl(target);
    if (!app || documentUrl(target) !== documentUrl(requestUrl)) return null;
    if (url.searchParams.get('chain') !== String(app.chainId)) return null;
    if (url.searchParams.get('contract') !== app.address) return null;
    if (!/^0x[0-9a-f]{64}$/i.test(url.searchParams.get('hash') || '')) return null;

    const conflict = url.searchParams.get('conflict') === '1';
    const token = url.searchParams.get('token') || '';
    if (!conflict && !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    if (conflict && token) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function interstitialResponse(location) {
  return new Response('Freedom blocked unverified onchain application code.', {
    status: 451,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      [GATE_HEADER]: encodeGateUrl(location),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function abortError(message) {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

// The handler's deadline and the page's abort, as one signal: either one
// cancels the core's read (deviation `web3-cancel`) and answers 504.
function readSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(abortError('onchain app request timed out')),
    Math.max(0, timeoutMs)
  );
  const onAbort = () => controller.abort(abortError('onchain app request aborted'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener?.('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    },
  };
}

// Starts the read and settles as it does, or rejects with the signal's
// reason once it aborts: the handler answers on time whatever the read does.
// A signal already aborted starts nothing.
function untilAborted(read, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort;
  return Promise.race([
    Promise.resolve().then(read),
    new Promise((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => signal.removeEventListener('abort', onAbort));
}

// The status a failed read answers (design 0006, `chain.html`, Errors):
// - 413 only for the core's own error for a document over the limit; a
//   node's error carrying the same code is a 502 (deviation `web3-413`);
// - 504 for the handler's deadline, the page's abort, and the core's
//   `deadline` or `cancelled`, as today's timeouts;
// - 503 for `busy`;
// - 502 for everything else: `budget`, `too_large`, a second
//   `reconfigured`, a node's error, the core's own decode errors.
function failureStatus(error, aborted = false) {
  if (aborted || error?.name === 'AbortError') return 504;
  const failure = failureOf(error);
  if (failure?.code === 'chain_error' && failure.kind === 'core' && error.code === TOO_LARGE_CODE) {
    return 413;
  }
  if (failure?.code === 'deadline' || failure?.code === 'cancelled') return 504;
  if (failure?.code === 'busy') return 503;
  return 502;
}

function failureResponse(error, requestUrl, aborted) {
  const loggedUrl = redactUrlForLog(requestUrl);
  switch (failureStatus(error, aborted)) {
    case 413:
      log.warn(`[onchain-app] rejected oversized html() response for ${loggedUrl}`);
      return textResponse(413, error.message);
    case 504:
      log.warn(`[onchain-app] timed out loading ${loggedUrl}`);
      return textResponse(504, 'onchain application read timed out');
    case 503:
      log.warn(`[onchain-app] chain data busy loading ${loggedUrl}`);
      return textResponse(503, 'onchain application read is busy; try again shortly');
    default:
      log.warn(`[onchain-app] failed to load ${loggedUrl}: ${error?.message || error}`);
      return textResponse(
        502,
        'the contract did not return a valid ERC-8244 html() document on this chain'
      );
  }
}

async function handleOnchainAppRequest(
  request,
  {
    chainHtml = chainData.chainHtml,
    timeoutMs = REQUEST_TIMEOUT_MS,
    trustState = standaloneTrustState,
  } = {}
) {
  const method = (request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return textResponse(405, 'onchain applications only support GET and HEAD', {
      Allow: 'GET, HEAD',
    });
  }

  const app = parseOnchainAppUrl(request.url);
  if (!app) {
    return textResponse(
      400,
      'invalid onchain application URL; expected web3://<contract>.eip155-<chainId>/'
    );
  }

  if (method === 'GET') {
    const approvalToken = requestHeader(request, APPROVAL_HEADER);
    const approvedCandidate = trustState.consume(approvalToken, request.url, app);
    if (approvedCandidate) {
      return htmlResponse(
        approvedCandidate.html,
        approvedCandidate.app,
        approvedCandidate.provenance,
        approvedCandidate.chainResult,
        method
      );
    }
  }

  const read = readSignal(request.signal, timeoutMs);
  try {
    const answer = await untilAborted(
      () =>
        chainHtml(app.chainId, app.address, {
          // The document fetch is the first app-driven read. Give it the
          // same per-origin latency budget and adaptive fall-through as the
          // EIP-1193 calls the loaded document will make afterwards.
          origin: getPermissionKey(request.url),
          signal: read.signal,
          deadlineMs: timeoutMs,
        }),
      read.signal
    );
    const chainResult = {
      source: answer.source,
      verified: answer.verified,
      trust: answer.trust,
    };
    const provenance = buildOnchainProvenance(answer.htmlHash, app, chainResult);
    // The core's class is the gate's input (`trusted`, `conflict` or
    // `untrusted`); an exactly approved document passes whatever it says.
    if (
      method === 'GET' &&
      answer.class !== 'trusted' &&
      !trustState.isApproved(app, provenance.htmlHash)
    ) {
      const conflict = answer.class === 'conflict';
      const token = conflict
        ? null
        : trustState.stage({
            app,
            chainResult,
            html: answer.html,
            provenance,
            requestUrl: documentUrl(request.url),
          });
      return interstitialResponse(
        buildOnchainInterstitialUrl({
          app,
          provenance,
          requestUrl: request.url,
          token,
          conflict,
        })
      );
    }
    return htmlResponse(answer.html, app, provenance, chainResult, method);
  } catch (error) {
    return failureResponse(error, request.url, read.signal.aborted);
  } finally {
    read.done();
  }
}

function responseHeader(responseHeaders, name) {
  const wanted = name.toLowerCase();
  for (const [key, values] of Object.entries(responseHeaders || {})) {
    if (key.toLowerCase() !== wanted) continue;
    return Array.isArray(values) ? values[0] : values;
  }
  return null;
}

function documentUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

// Strip the gate header from a response that is not going to a top-level
// navigation. Returns the remaining headers, or null when there was nothing
// to strip (so the dispatcher chain is left untouched).
function withoutGateHeader(responseHeaders) {
  const wanted = GATE_HEADER.toLowerCase();
  let stripped = false;
  const remaining = {};
  for (const [key, value] of Object.entries(responseHeaders || {})) {
    if (key.toLowerCase() === wanted) {
      stripped = true;
      continue;
    }
    remaining[key] = value;
  }
  return stripped ? remaining : null;
}

function captureOnchainProvenance(details) {
  if (details?.resourceType !== 'mainFrame') {
    // Defence in depth behind guardOnchainAppRequest: the gate header carries
    // the single-use approval token, and Chromium enforces no CORS on a
    // custom-scheme response — so it must never reach a reader that is not
    // Freedom's own top-level navigation, whatever future path served it.
    if (!documentUrl(details?.url).startsWith('web3://')) return null;
    const responseHeaders = withoutGateHeader(details?.responseHeaders);
    return responseHeaders ? { responseHeaders } : null;
  }
  if (!documentUrl(details.url).startsWith('web3://')) return null;
  const gateUrl = decodeGateUrl(responseHeader(details.responseHeaders, GATE_HEADER), details.url);
  if (gateUrl && details.statusCode === 451) {
    const contents = details.webContents;
    if (contents) {
      // Leave the webRequest callback stack before replacing the blocked
      // response. Starting the file navigation synchronously from
      // onHeadersReceived makes Chromium abort the replacement itself.
      setImmediate(() => {
        if (contents.isDestroyed?.()) return;
        try {
          Promise.resolve(contents.loadURL?.(gateUrl)).catch((error) => {
            log.warn(`[onchain-app] failed to open trust interstitial: ${error?.message || error}`);
          });
        } catch (error) {
          log.warn(`[onchain-app] failed to open trust interstitial: ${error?.message || error}`);
        }
      });
    }
    return null;
  }
  if (details.statusCode !== 200) return null;
  const encoded = responseHeader(details.responseHeaders, PROVENANCE_HEADER);
  const provenance = decodeOnchainProvenance(encoded);
  const contents = details.webContents;
  if (!provenance || !contents?.id) return null;

  provenanceByWebContentsId.set(contents.id, {
    url: documentUrl(details.url),
    provenance,
  });
  if (!observedWebContentsIds.has(contents.id)) {
    observedWebContentsIds.add(contents.id);
    contents.once?.('destroyed', () => {
      provenanceByWebContentsId.delete(contents.id);
      observedWebContentsIds.delete(contents.id);
    });
  }
  return null;
}

/**
 * onBeforeRequest guard: drop every `web3:` request that is not a top-level
 * navigation.
 *
 * An onchain app is only ever a top-level document — `frame-ancestors 'none'`
 * plus `X-Frame-Options: DENY` say so, and its own CSP denies it any
 * subresource fetch — so nothing legitimate loads this scheme as a
 * subresource. Web content could, though: nothing in a custom-scheme request
 * reaching `protocol.handle` is trustworthy (Chromium sends no `Origin`
 * header for one and does not enforce CORS on the response either), so a
 * plain `fetch('web3://<app>.eip155-1/')` from a hostile page used to read
 * the 451 gate response in full — including the single-use approval token —
 * replay it with the approval header, and silently pre-approve unverified
 * app code for the whole session before the user ever saw the interstitial.
 * The same reachability let any page grind the staged-document FIFO and evict
 * a real user's pending token.
 *
 * The initiating request's resource type, taken from the network layer before
 * the handler runs, is the only value the main process can trust here. Fails
 * closed: a request Chromium cannot attribute to a main frame is cancelled.
 */
function guardOnchainAppRequest(details) {
  if (!/^web3:/i.test(details?.url || '')) return null;
  if (details.resourceType === 'mainFrame') return null;
  log.warn('[onchain-app] Blocked a web3: request that is not a top-level navigation');
  return { cancel: true };
}

function installOnchainProvenanceCapture() {
  registerWebRequestHandler('onBeforeRequest', 'onchain-app-guard', guardOnchainAppRequest, {
    failClosed: true,
  });
  registerWebRequestHandler('onHeadersReceived', 'onchain-provenance', captureOnchainProvenance);
}

function registerOnchainProvenanceIpc() {
  const { ipcMain, webContents } = require('electron');
  const IPC = require('../../shared/ipc-channels');
  ipcMain.handle(IPC.ONCHAIN_APP_GET_PROVENANCE, (event, payload = {}) => {
    const webContentsId = Number(payload.webContentsId);
    if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0) return null;
    const guest = webContents.fromId(webContentsId);
    if (!guest || guest.hostWebContents?.id !== event.sender.id) return null;
    const record = provenanceByWebContentsId.get(webContentsId);
    if (!record || record.url !== documentUrl(payload.url)) return null;
    return record.provenance;
  });
}

function registerOnchainAppProtocol(targetSession, { privatePartition = null } = {}) {
  if (!targetSession?.protocol?.handle) {
    log.warn('[onchain-app] session.protocol.handle unavailable — skipping');
    return;
  }
  const isPrivate = !!privatePartition;
  const trustState = createOnchainAppTrustState();
  try {
    targetSession.protocol.handle('web3', (request) =>
      runWithPrivateLogContext(isPrivate, () => handleOnchainAppRequest(request, { trustState }))
    );
    log.info('[onchain-app] web3: handler registered');
  } catch (error) {
    log.error('[onchain-app] failed to register web3: handler:', error);
  }
}

module.exports = {
  APPROVAL_HEADER,
  DEFAULT_CHAIN_ID,
  GATE_HEADER,
  ONCHAIN_APP_CSP,
  ONCHAIN_APP_PERMISSIONS_POLICY,
  REQUEST_TIMEOUT_MS,
  PROVENANCE_HEADER,
  buildOnchainProvenance,
  buildOnchainInterstitialUrl,
  captureOnchainProvenance,
  decodeOnchainProvenance,
  encodeOnchainProvenance,
  failureStatus,
  guardOnchainAppRequest,
  handleOnchainAppRequest,
  installOnchainProvenanceCapture,
  parseOnchainAppUrl,
  createOnchainAppTrustState,
  registerOnchainProvenanceIpc,
  registerOnchainAppProtocol,
};

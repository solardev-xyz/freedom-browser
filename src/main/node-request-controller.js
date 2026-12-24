'use strict';

const crypto = require('crypto');
const { OPERATIONS, MAX_NODE_RESPONSE_BYTES, canonicalNodeRequestPath } = require('./automation/contract/operations');
const { AutomationError, ERROR_CODES } = require('./automation/contract/errors');
const { EFFECTS, decideEffectPolicy, unknownClassification } = require('./agent/effect-classifier');
const { OPERATION_STATES } = require('./agent/node-operation-store');
const nodeReads = require('./swarm/node-read-boundary');

const DEFAULT_READ_TIMEOUT_MS = 10_000;
const DEFAULT_INTERACTIVE_TIMEOUT_MS = 10_000;
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_MUTATION_TIMEOUT_MS = 300_000;
const RESPONSE_HEADER_ALLOWLIST = new Set([
  'content-length',
  'content-type',
  'etag',
  'last-modified',
  'location',
  'swarm-blocklist',
  'swarm-feed-index',
  'swarm-tag',
]);

function defaultGetAntApiUrl() {
  return require('./service-registry').getAntApiUrl();
}

function defaultServeIpfsRequest(request) {
  return require('./ipfs-manager').serveNativeGatewayRequest(request);
}

const SERVICE_PROTOCOLS = Object.freeze({
  ant: Object.freeze({ transport: 'http', wireProtocol: 'Bee HTTP API' }),
  ipfs: Object.freeze({ transport: 'gateway', wireProtocol: 'Freedom IPFS native gateway' }),
});

// Ant writes that spend from the node's wallet: a postage batch's purchase,
// top-up or dilution, staking, the chequebook, the wallet, a transaction's
// resend or cancel, and antd's own storage and settlement routes. The Agent
// never sends these through the generic request: the node pays only for what
// the user approved in the approvals panel (Freedom's storage setup, which the
// chain bridge also holds the node to), and an Agent sheet's approval is not
// that.
const WALLET_SPENDING_ROUTE =
  /^\/(?:(?:stamps|stake|chequebook|wallet|transactions)|v0\/(?:storage\/(?:buy|extend)|settlement))(?:\/|$)/i;

// Ant's price reads name the node's wallet and how much xDAI to send it.
// Freedom asks the user to pay only its own node key, checked first
// (swarm_storage, #1571): the generic read returns only the price fields
// below, each in its own form, and a refusal only as its status and
// Freedom's words. Nothing else of the node's answer (its wallet, what to
// send, its messages or nested reasons) reaches the Agent.
const PAYMENT_READ_ROUTE = /^\/v0\/(?:storage\/quote|settlement\/deposit)(?:\/|$)/i;
const DIGITS = (value) => (typeof value === 'string' && /^\d{1,78}$/.test(value)) || (Number.isSafeInteger(value) && value >= 0);
const PRICE_FIELDS = Object.freeze({
  depth: (value) => Number.isInteger(value) && value >= 0 && value <= 64,
  days: (value) => Number.isInteger(value) && value >= 0 && value <= 100_000,
  amountPerChunk: DIGITS,
  planCostPlur: DIGITS,
  settlementDepositPlur: DIGITS,
  depositPlur: DIGITS,
  targetPlur: DIGITS,
  shortfallPlur: DIGITS,
  walletBzzPlur: DIGITS,
  walletXdaiWei: DIGITS,
  bzzToAcquirePlur: DIGITS,
  swapInputWei: DIGITS,
  gasReserveWei: DIGITS,
  xdaiRequiredWei: DIGITS,
  sufficientFunds: (value) => typeof value === 'boolean',
  needsTopUp: (value) => typeof value === 'boolean',
  managed: (value) => typeof value === 'boolean',
});

const PAYMENT_READ_UNAVAILABLE = JSON.stringify({
  unavailable: "Freedom doesn't return this price read here. swarm_storage prices a purchase, and Freedom's publishing setup shows what to send while it holds.",
});

function isPaymentRead(service, request) {
  return service === 'ant' && PAYMENT_READ_ROUTE.test(String(request?.path ?? '').split('?')[0]);
}

function priceReadBody(service, request, response) {
  const body = response?.body ?? '';
  if (!isPaymentRead(service, request)) return body;
  // A HEAD has no body.
  if (String(request?.method ?? '').toUpperCase() === 'HEAD' && body === '') return body;
  const status = Number(response?.status);
  if (!(status >= 200 && status < 300)) {
    return JSON.stringify({
      code: Number.isInteger(status) ? status : null,
      message: `The Swarm node refused this price read${Number.isInteger(status) ? ` (HTTP ${status})` : ''}. swarm_storage prices a purchase, and Freedom's publishing setup shows what to send while it holds.`,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return PAYMENT_READ_UNAVAILABLE;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return PAYMENT_READ_UNAVAILABLE;
  // Freedom's own explanation (normalized already, on its way into the
  // store) stays as it is when read back.
  if (Object.keys(parsed).length === 1 && parsed.unavailable === JSON.parse(PAYMENT_READ_UNAVAILABLE).unavailable) return PAYMENT_READ_UNAVAILABLE;
  const kept = {};
  for (const [field, valid] of Object.entries(PRICE_FIELDS)) {
    if (Object.hasOwn(parsed, field) && valid(parsed[field])) kept[field] = parsed[field];
  }
  return JSON.stringify(kept);
}

// A stored response as the Agent may see it: a price read reduced to its
// price fields (also one kept by an earlier version), its length counted
// for what is returned.
function agentResponse(service, request, response) {
  if (!response || !isPaymentRead(service, request)) return response;
  const body = priceReadBody(service, request, response);
  const bytes = Buffer.byteLength(body, 'utf8');
  const status = Number.isInteger(Number(response.status)) ? Number(response.status) : 0;
  // Built from Freedom's own fields only: the status, the normalized body
  // and headers Freedom writes. The node's reason phrase and header values
  // never pass.
  const headers = body ? { 'content-type': 'application/json', 'content-length': String(bytes) } : {};
  return Object.freeze({ status, statusText: '', headers: Object.freeze(headers), body, bytes });
}

function isWalletSpendingWrite(service, request) {
  if (service !== 'ant' || ['GET', 'HEAD'].includes(request.method)) return false;
  return WALLET_SPENDING_ROUTE.test(String(request.path).split('?')[0]);
}

function minimumEffectForMethod(method) {
  if (method === 'GET' || method === 'HEAD') return EFFECTS.READ;
  if (method === 'DELETE') return EFFECTS.DESTRUCTIVE;
  return EFFECTS.REVERSIBLE_ADMIN;
}

function approved(decision) {
  return (
    decision === true ||
    decision === 'approved' ||
    (decision && typeof decision === 'object' && decision.status === 'approved')
  );
}

function opaqueOperationId() {
  return `node_op_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

function observeOperation(promise, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', handleAbort);
      resolve(result);
    };
    const handleAbort = () => finish({ kind: 'aborted' });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      finish({ kind: 'aborted' });
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });
    promise.then(finish, (error) => finish({ kind: 'error', error }));
  });
}

class MemoryNodeOperationStore {
  constructor(options = {}) {
    this.now = options.now || Date.now;
    this.operations = new Map();
  }

  create(entry) {
    const operation = {
      ...entry,
      state: OPERATION_STATES.NOT_DISPATCHED,
      createdAt: entry.createdAt || this.now(),
      updatedAt: entry.createdAt || this.now(),
    };
    this.operations.set(entry.operationId, operation);
    return Object.freeze({ ...operation });
  }

  markInFlight(operationId) {
    return this.#update(operationId, {
      state: OPERATION_STATES.IN_FLIGHT,
      error: undefined,
    });
  }

  markResponded(operationId, response) {
    return this.#update(operationId, {
      state: OPERATION_STATES.RESPONDED,
      response,
      error: undefined,
    });
  }

  markDeliveryUncertain(operationId, error) {
    return this.#update(operationId, {
      state: OPERATION_STATES.DELIVERY_UNCERTAIN,
      error,
    });
  }

  get(operationId, ownerId) {
    const operation = this.operations.get(operationId);
    return operation?.ownerId === ownerId ? Object.freeze({ ...operation }) : null;
  }

  getAny(operationId) {
    const operation = this.operations.get(operationId);
    return operation ? Object.freeze({ ...operation }) : null;
  }

  listRecent(ownerId, limit = 20) {
    return [...this.operations.values()]
      .filter((operation) => operation.ownerId === ownerId)
      .sort((first, second) => second.updatedAt - first.updatedAt)
      .slice(0, limit)
      .map((operation) => Object.freeze({ ...operation }));
  }

  #update(operationId, changes) {
    const operation = this.operations.get(operationId);
    if (!operation) return null;
    const updated = { ...operation, ...changes, updatedAt: this.now() };
    this.operations.set(operationId, updated);
    return Object.freeze({ ...updated });
  }
}

function fixedEndpoint(base, path, service = 'node') {
  let baseUrl;
  try {
    baseUrl = new URL(base);
  } catch {
    throw new AutomationError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      `The ${service} node API endpoint is unavailable`
    );
  }
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new AutomationError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      `The ${service} node API endpoint is unavailable`
    );
  }
  const target = new URL(path, `${baseUrl.origin}/`);
  if (target.origin !== baseUrl.origin) {
    throw new AutomationError(ERROR_CODES.INVALID_ARGUMENT, 'Node requests cannot change host');
  }
  return target;
}

async function readBoundedResponse(response, maxBytes = MAX_NODE_RESPONSE_BYTES) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new AutomationError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      `Node response exceeds the ${maxBytes}-byte limit`
    );
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const body = await response.text();
    if (Buffer.byteLength(body, 'utf8') > maxBytes) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `Node response exceeds the ${maxBytes}-byte limit`
      );
    }
    return body;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new AutomationError(
          ERROR_CODES.CAPABILITY_UNAVAILABLE,
          `Node response exceeds the ${maxBytes}-byte limit`
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

function safeResponseHeaders(headers) {
  const result = {};
  if (!headers || typeof headers.entries !== 'function') return result;
  for (const [name, value] of headers.entries()) {
    if (RESPONSE_HEADER_ALLOWLIST.has(name.toLowerCase())) result[name.toLowerCase()] = value;
  }
  return result;
}

class NodeRequestController {
  constructor(options = {}) {
    this.getAntApiUrl = options.getAntApiUrl || defaultGetAntApiUrl;
    this.serveIpfsRequest = options.serveIpfsRequest || defaultServeIpfsRequest;
    this.fetch = options.fetch || globalThis.fetch;
    const legacyTimeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(1, options.timeoutMs)
      : null;
    this.readTimeoutMs = Number.isFinite(options.readTimeoutMs)
      ? Math.max(1, options.readTimeoutMs)
      : legacyTimeoutMs || DEFAULT_READ_TIMEOUT_MS;
    this.interactiveTimeoutMs = Number.isFinite(options.interactiveTimeoutMs)
      ? Math.max(1, options.interactiveTimeoutMs)
      : legacyTimeoutMs || DEFAULT_INTERACTIVE_TIMEOUT_MS;
    this.mutationTimeoutMs = Number.isFinite(options.mutationTimeoutMs)
      ? Math.max(1, options.mutationTimeoutMs)
      : DEFAULT_MUTATION_TIMEOUT_MS;
    this.statusWaitTimeoutMs = Number.isFinite(options.statusWaitTimeoutMs)
      ? Math.max(1, options.statusWaitTimeoutMs)
      : DEFAULT_STATUS_WAIT_TIMEOUT_MS;
    this.maxResponseBytes = Number.isFinite(options.maxResponseBytes)
      ? Math.max(1, options.maxResponseBytes)
      : MAX_NODE_RESPONSE_BYTES;
    this.operationStore = options.operationStore || new MemoryNodeOperationStore(options);
    this.operationIdFactory = options.operationIdFactory || opaqueOperationId;
    this.activeOperations = new Map();
    this.disposed = false;
    if (typeof this.fetch !== 'function') {
      throw new TypeError('Node requests require an HTTP transport');
    }
  }

  async request(input, context = {}) {
    input = { ...input, request: { ...input.request, path: canonicalNodeRequestPath(input.request.path) } };
    if (input.service === 'radicle') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Raw Radicle requests are unavailable for the embedded node; use node status or lifecycle controls'
      );
    }
    const protocol = SERVICE_PROTOCOLS[input.service];
    if (!protocol || protocol.transport !== input.transport) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'This node request transport is unavailable'
      );
    }
    if (input.service !== 'ipfs') this.#httpEndpointFor(input.service);
    if (isWalletSpendingWrite(input.service, input.request)) {
      throw new AutomationError(
        ERROR_CODES.POLICY_DENIED,
        "Ant writes that spend from the node's wallet are unavailable to node_request. Storage purchases, extensions and deposit top-ups go through swarm_storage, which the user approves in Freedom's approvals panel."
      );
    }
    const classification =
      typeof context.classifyEffect === 'function'
        ? await context.classifyEffect({
            domain: 'node',
            action: {
              service: input.service,
              transport: input.transport,
              request: input.request,
            },
            trustedContext: {
              endpointAuthority:
                input.service === 'ipfs'
                  ? 'Freedom-managed native node instance'
                  : 'Freedom service registry',
              wireProtocol: protocol.wireProtocol,
            },
          })
        : unknownClassification('classifier_unavailable');
    const policy = decideEffectPolicy(classification, {
      minimumEffect: minimumEffectForMethod(input.request.method),
    });
    if (policy.decision === 'approval') {
      if (typeof context.requestApproval !== 'function') {
        throw new AutomationError(
          ERROR_CODES.APPROVAL_REQUIRED,
          'This node request requires user approval'
        );
      }
      const decision = await context.requestApproval({
        action: 'node_request',
        operation: OPERATIONS.NODE_REQUEST,
        label: `${input.request.method} ${input.request.path}`,
        nodeRequest: {
          service: input.service,
          transport: input.transport,
          request: input.request,
          effect: policy.effect,
          classification: policy.classification,
        },
      });
      if (!approved(decision)) {
        throw new AutomationError(ERROR_CODES.USER_CANCELLED, 'The user declined the node request');
      }
    }

    if (this.disposed) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Direct node requests are shutting down'
      );
    }
    if (context.signal?.aborted) {
      throw new AutomationError(ERROR_CODES.USER_CANCELLED, 'The node request was cancelled');
    }

    const ownerId =
      typeof context.conversationId === 'string' && context.conversationId
        ? context.conversationId
        : 'local';
    const operationId = this.operationIdFactory();
    const bodySha256 =
      input.request.body === undefined
        ? null
        : crypto.createHash('sha256').update(input.request.body).digest('hex');
    this.operationStore.create({
      operationId,
      ownerId,
      service: input.service,
      transport: input.transport,
      effect: policy.effect,
      request: {
        method: input.request.method,
        path: input.request.path,
        headerNames: Object.keys(input.request.headers || {}).sort(),
        ...(bodySha256 && { bodySha256 }),
      },
    });
    this.operationStore.markInFlight(operationId);

    const stateChanging = policy.effect !== EFFECTS.READ;
    const active = this.#beginOperation(input, operationId, {
      stateChanging,
      timeoutMs: stateChanging ? this.mutationTimeoutMs : this.readTimeoutMs,
    });
    this.activeOperations.set(operationId, active);
    void active.promise.finally(() => this.activeOperations.delete(operationId));

    const observed = await observeOperation(
      active.promise,
      stateChanging ? this.interactiveTimeoutMs : this.readTimeoutMs,
      context.signal
    );
    if (observed.kind === 'result') return observed.value;
    if (observed.kind === 'error') throw observed.error;

    if (stateChanging) {
      return this.#operationResult(this.operationStore.getAny(operationId));
    }

    active.abort(observed.kind === 'aborted' ? 'caller' : 'deadline');
    const settled = await active.promise;
    if (settled.kind === 'result') return settled.value;
    throw settled.error;
  }

  async status(input, context = {}) {
    const ownerId =
      typeof context.conversationId === 'string' && context.conversationId
        ? context.conversationId
        : 'local';
    if (!input.operationId) {
      const operations = this.operationStore.listRecent(ownerId, 20);
      return Object.freeze({
        operations: Object.freeze(operations.map((operation) => this.#operationSummary(operation))),
        summary: Object.freeze({
          count: operations.length,
          inFlight: operations.filter((operation) => operation.state === OPERATION_STATES.IN_FLIGHT)
            .length,
          uncertain: operations.filter(
            (operation) => operation.state === OPERATION_STATES.DELIVERY_UNCERTAIN
          ).length,
        }),
      });
    }
    const operation = this.operationStore.get(input.operationId, ownerId);
    if (!operation) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'This node operation is unavailable in the current conversation'
      );
    }
    const active = this.activeOperations.get(input.operationId);
    if (operation.state === OPERATION_STATES.IN_FLIGHT && active) {
      await observeOperation(active.promise, this.statusWaitTimeoutMs);
    }
    return this.#operationResult(this.operationStore.get(input.operationId, ownerId));
  }

  async dispose() {
    this.disposed = true;
    const active = [...this.activeOperations.values()];
    for (const operation of active) operation.abort('shutdown');
    await Promise.allSettled(active.map((operation) => operation.promise));
    this.activeOperations.clear();
  }

  #beginOperation(input, operationId, options) {
    const abortController = new AbortController();
    let abortReason = null;
    const abort = (reason) => {
      if (abortController.signal.aborted) return;
      abortReason = reason;
      abortController.abort();
    };
    const timeout = setTimeout(() => abort('deadline'), options.timeoutMs);
    timeout.unref?.();
    const promise = (async () => {
      // A diagnostic read of the batch list, a batch, the wallet, the
      // chequebook or a price (node-read-boundary.js, Codex round 38): the
      // node's own answer, before any filtering for the agent, is recorded
      // for the setup service as it comes. Only a dispatched request: a
      // stored result replayed later is never recorded again.
      // A read of the list or a batch waits while a resize samples its own
      // (node-read-boundary.js gate, Codex round 58).
      const turn = input.service === 'ant' ? nodeReads.gate({ method: input.request.method, path: input.request.path }) : null;
      if (turn) await turn;
      let boundaryRead =
        input.service === 'ant'
          ? nodeReads.begin({ method: input.request.method, path: input.request.path, backend: this.getAntApiUrl() })
          : null;
      try {
        const response = await this.#dispatch(input, abortController.signal);
        const body =
          input.request.method === 'HEAD'
            ? ''
            : await readBoundedResponse(response, this.maxResponseBytes);
        if (boundaryRead) {
          const ok = response.status >= 200 && response.status <= 299;
          nodeReads.settle(boundaryRead, { ok, status: response.status, data: nodeReads.parsedBody(body) });
          boundaryRead = null;
        }
        const normalizedResponse = agentResponse(input.service, input.request, Object.freeze({
          status: response.status,
          statusText: response.statusText || '',
          headers: Object.freeze(safeResponseHeaders(response.headers)),
          body,
          bytes: Buffer.byteLength(body, 'utf8'),
        }));
        const operation = this.operationStore.markResponded(operationId, normalizedResponse);
        return { kind: 'result', value: this.#operationResult(operation) };
      } catch (error) {
        // The node's failure, or its read running past the deadline (round
        // 41): a failed read, at the request id it was sent with. Never a
        // deliberate cancel or the shutdown.
        if (boundaryRead && (abortReason === null || abortReason === 'deadline')) nodeReads.settle(boundaryRead, {});
        if (options.stateChanging) {
          const operation = this.operationStore.markDeliveryUncertain(operationId, {
            code: 'NODE_DELIVERY_UNCERTAIN',
            message:
              abortReason === 'shutdown'
                ? 'Freedom shut down before the node response was received'
                : abortReason === 'deadline'
                  ? 'Freedom reached its background deadline before the node responded'
                  : 'Freedom lost observability after attempting to dispatch the node request',
          });
          return { kind: 'result', value: this.#operationResult(operation) };
        }
        this.operationStore.markDeliveryUncertain(operationId, {
          code: 'NODE_RESPONSE_UNAVAILABLE',
          message: 'Freedom did not receive a complete response from the node',
        });
        const normalizedError =
          abortReason === 'caller'
            ? new AutomationError(ERROR_CODES.USER_CANCELLED, 'The node request was cancelled')
            : error instanceof AutomationError
              ? error
              : new AutomationError(
                  ERROR_CODES.CAPABILITY_UNAVAILABLE,
                  `The ${input.service} node request failed`,
                  { cause: error }
                );
        return { kind: 'error', error: normalizedError };
      } finally {
        clearTimeout(timeout);
      }
    })();
    return { promise, abort };
  }

  #operationResult(operation) {
    const retrySafety = operation.effect === EFFECTS.READ ? 'safe' : 'unsafe';
    // As the Agent may see it, worked out once (agentResponse).
    const response = agentResponse(operation.service, operation.request, operation.response);
    const publicOperation = Object.freeze({
      operationId: operation.operationId,
      state: operation.state,
      retrySafety,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
      ...(operation.error && { error: operation.error }),
    });
    return Object.freeze({
      service: operation.service,
      transport: operation.transport,
      effect: operation.effect,
      request: Object.freeze({
        method: operation.request.method,
        path: operation.request.path,
      }),
      operation: publicOperation,
      ...(response && { response }),
      summary: Object.freeze({
        operationId: operation.operationId,
        state: operation.state,
        retrySafety,
        service: operation.service,
        effect: operation.effect,
        method: operation.request.method,
        path: operation.request.path,
        ...(response && {
          status: response.status,
          bytes: response.bytes,
        }),
      }),
    });
  }

  #operationSummary(operation) {
    return Object.freeze({
      operationId: operation.operationId,
      state: operation.state,
      retrySafety: operation.effect === EFFECTS.READ ? 'safe' : 'unsafe',
      service: operation.service,
      effect: operation.effect,
      method: operation.request.method,
      path: operation.request.path,
      ...(operation.response && {
        status: operation.response.status,
        bytes: agentResponse(operation.service, operation.request, operation.response).bytes,
      }),
      ...(operation.error && { error: operation.error }),
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
    });
  }

  #httpEndpointFor(service) {
    const endpoint = service === 'ant' ? this.getAntApiUrl() : null;
    if (!endpoint) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `The ${service} node API is not currently available`
      );
    }
    return fixedEndpoint(endpoint, '/', service);
  }

  #dispatch(input, signal) {
    if (input.service === 'ipfs') {
      return this.serveIpfsRequest({
        path: input.request.path,
        method: input.request.method,
        headers: new Headers(input.request.headers || {}),
        signal,
      });
    }
    const endpoint = this.#httpEndpointFor(input.service);
    const target = fixedEndpoint(endpoint, input.request.path, input.service);
    return this.fetch(target, {
      method: input.request.method,
      headers: input.request.headers,
      ...(input.request.body !== undefined && { body: input.request.body }),
      redirect: 'error',
      signal,
    });
  }
}

module.exports = {
  NodeRequestController,
  fixedEndpoint,
  minimumEffectForMethod,
  readBoundedResponse,
  safeResponseHeaders,
  SERVICE_PROTOCOLS,
};

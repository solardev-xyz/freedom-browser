/**
 * Ethereum provider injection source.
 *
 * IMPORTANT: this file is source-as-data. It never executes in a Node
 * context — the main process reads it as text and serves it to the
 * sandboxed webview preload, which executes it in the target page's main
 * world before document scripts run (with a DOM-script fallback). Running
 * inside the page means: no `require`, no Electron APIs, no Node built-ins,
 * no access to the preload's scope.
 * Anything this file needs from the main/preload side must arrive via
 * window.postMessage or the __FREEDOM_PROVIDER_CONFIG__ preamble.
 *
 * Kept in its own file so it can be unit-tested in isolation (compile
 * via `new Function('window', SOURCE)`, evaluate against a fake window,
 * assert the provider shape).
 */
(function () {
  // A fallback after a partially successful early install must not replace
  // the live provider or duplicate its EIP-6963/event listeners.
  if (window.ethereum?.isFreedomBrowser) return;

  const pendingRequests = new Map();
  let requestId = 0;
  // Methods that can open a wallet prompt (connect, message and typed-data
  // signing, transactions; an auto-approved one can still ask to unlock).
  // They get no deadline here: the user may take minutes on the prompt
  // (typing the vault password, collecting multi-owner signatures), and a
  // page that gave up meanwhile would never see the answer the prompt still
  // produces (#1622). The request ends when the prompt is decided, or with
  // the document, which also closes its prompt (dapp-provider.js).
  const PROMPT_METHODS = new Set([
    'eth_requestAccounts',
    'personal_sign',
    'eth_signTypedData_v4',
    'eth_sendTransaction',
  ]);
  const REQUEST_TIMEOUT_MS = 60000;
  const eventListeners = {
    connect: [],
    disconnect: [],
    chainChanged: [],
    accountsChanged: [],
    message: [],
  };
  const providerState = { chainId: null, accounts: [], isConnected: false };

  function emitEvent(event, data) {
    if (eventListeners[event]) {
      eventListeners[event].forEach((h) => {
        try {
          h(data);
        } catch {
          /* swallow listener errors */
        }
      });
    }
  }

  window.ethereum = {
    // isMetaMask is kept intentionally alongside EIP-6963 announcement so
    // older dapps that sniff window.ethereum.isMetaMask still connect.
    // Modern dapps (Wagmi, Web3Modal, RainbowKit) pick us up via 6963
    // instead and ignore this flag. Revisit dropping after ~6 months of
    // 6963 adoption telemetry — see PR description for the tradeoff.
    isMetaMask: true,
    isFreedomBrowser: true,
    get chainId() {
      return providerState.chainId;
    },
    get selectedAddress() {
      return providerState.accounts[0] || null;
    },
    get networkVersion() {
      return providerState.chainId ? String(parseInt(providerState.chainId, 16)) : null;
    },
    isConnected: () => providerState.isConnected,
    request: async function ({ method, params }) {
      const id = ++requestId;
      console.log('[ethereum] Request:', id, method, params);
      return new Promise((resolve, reject) => {
        pendingRequests.set(id, { resolve, reject });
        console.log(
          '[ethereum] Stored pending request:',
          id,
          'total pending:',
          pendingRequests.size
        );
        window.postMessage(
          { type: 'FREEDOM_ETHEREUM_REQUEST', id, method, params: params || [] },
          '*'
        );
        if (PROMPT_METHODS.has(method)) return;
        setTimeout(() => {
          if (pendingRequests.has(id)) {
            pendingRequests.delete(id);
            reject(new Error('Request timed out'));
          }
        }, REQUEST_TIMEOUT_MS);
      });
    },
    on: function (event, handler) {
      if (eventListeners[event]) eventListeners[event].push(handler);
      return this;
    },
    removeListener: function (event, handler) {
      if (eventListeners[event]) {
        const i = eventListeners[event].indexOf(handler);
        if (i > -1) eventListeners[event].splice(i, 1);
      }
      return this;
    },
    addListener: function (event, handler) {
      return this.on(event, handler);
    },
    removeAllListeners: function (event) {
      if (event && eventListeners[event]) eventListeners[event] = [];
      return this;
    },
    enable: function () {
      return this.request({ method: 'eth_requestAccounts' });
    },
    send: function (methodOrPayload, paramsOrCallback) {
      if (typeof methodOrPayload === 'string')
        return this.request({ method: methodOrPayload, params: paramsOrCallback });
      if (typeof paramsOrCallback === 'function') {
        this.sendAsync(methodOrPayload, paramsOrCallback);
        return;
      }
      return this.request({ method: methodOrPayload.method, params: methodOrPayload.params });
    },
    sendAsync: function (payload, callback) {
      this.request({ method: payload.method, params: payload.params })
        .then((result) => callback(null, { id: payload.id, jsonrpc: '2.0', result }))
        .catch((error) => callback(error, null));
    },
  };

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'FREEDOM_ETHEREUM_RESPONSE') {
      console.log(
        '[ethereum] Received response:',
        event.data.id,
        event.data.result,
        event.data.error
      );
      const pending = pendingRequests.get(event.data.id);
      console.log(
        '[ethereum] Pending request found:',
        !!pending,
        'pendingRequests size:',
        pendingRequests.size
      );
      if (pending) {
        pendingRequests.delete(event.data.id);
        if (event.data.error) {
          const err = new Error(event.data.error.message);
          err.code = event.data.error.code;
          pending.reject(err);
        } else {
          console.log('[ethereum] Resolving with:', event.data.result);
          pending.resolve(event.data.result);
        }
      }
    } else if (event.data.type === 'FREEDOM_ETHEREUM_EVENT') {
      if (event.data.event === 'chainChanged') providerState.chainId = event.data.data;
      else if (event.data.event === 'accountsChanged')
        providerState.accounts = event.data.data || [];
      else if (event.data.event === 'connect') {
        providerState.isConnected = true;
        providerState.chainId = event.data.data?.chainId;
      } else if (event.data.event === 'disconnect') {
        providerState.isConnected = false;
        providerState.accounts = [];
      }
      emitEvent(event.data.event, event.data.data);
    }
  });

  // EIP-6963: announce this provider to dapps that listen for multi-wallet
  // discovery. Config (uuid, name, icon, rdns) is seeded by the main process
  // via a __FREEDOM_PROVIDER_CONFIG__ preamble prepended to this source.
  // If the preamble is missing (main-process bug / race), log and skip the
  // 6963 announce — window.ethereum is already installed above, and the
  // legacy ethereum#initialized event below still fires, so dapps degrade
  // to the pre-6963 code path instead of losing provider support entirely.
  const providerConfig = window.__FREEDOM_PROVIDER_CONFIG__;
  delete window.__FREEDOM_PROVIDER_CONFIG__;
  if (providerConfig) {
    const providerDetail = Object.freeze({
      info: Object.freeze({ ...providerConfig }),
      provider: window.ethereum,
    });
    const announceProvider = () => {
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', { detail: providerDetail })
      );
    };
    window.addEventListener('eip6963:requestProvider', announceProvider);
    announceProvider();
  } else {
    console.error(
      '[ethereum] EIP-6963 provider config missing — preamble not prepended'
    );
  }

  // Legacy signal — some older dapps still wait for this.
  window.dispatchEvent(new Event('ethereum#initialized'));
})();

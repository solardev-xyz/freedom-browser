'use strict';

const { checkProviderAttestation } = require('./privacy-attestation');
const { fetchNearWithEvidence, fetchVeniceEncrypted } = require('./privacy-request');

const path = require('path');
const { randomUUID } = require('crypto');
const { isCompatibleId, cleanText, normalizeCompatibleUrl, normalizeCompatibleModels, discoverCompatibleModels, resolveCompatible, testCompatibleConnection } = require('./compatible-provider');
const { CLAUDE_PROVIDER_ID, CLAUDE_MODELS, checkClaudeLogin, discoverClaudeModels } = require('./claude-cli');
const { createClaudeSession } = require('./claude-session');
const { loadPiSdk } = require('./pi-sdk');
const { loginChatGPT } = require('./chatgpt-login');
const { describeOllamaModel, checkOllamaTools, toolsUnsupported } = require('./ollama-models');
const { classifyProviderFailure, PROVIDER_FAILURE_CATEGORIES } = require('./provider-failure');
const {
  PROVIDER_DEFINITIONS,
  CUSTOM_PROVIDERS,
  ProviderCatalog,
  runtimeModel,
  modelAllowed,
} = require('./provider-catalog');

const HOSTED_PROVIDERS = Object.freeze(
  Object.fromEntries(
    Object.entries(PROVIDER_DEFINITIONS)
      .filter(([, definition]) => !definition.authType)
      .map(([id, definition]) => [id, definition.name])
  )
);
const SUBSCRIPTION_PROVIDERS = Object.freeze({
  'anthropic-claude': 'Anthropic · Claude subscription',
  'openai-chatgpt': 'OpenAI · ChatGPT',
  'meta-subscription': 'Meta · Muse',
  'openai-codex': 'OpenAI · ChatGPT (legacy)',
});
const runtimeProviderId = id => ({ 'openai-chatgpt': 'openai', 'meta-subscription': 'meta' })[id] || id;
const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const MAX_TRACKED_CREDENTIAL_REFRESHES = 32;

// Pi 1.10 continues Anthropic conversations in server-held message threads on
// api.anthropic.com. Freedom keeps every request self-contained, as with Pi 1.5:
// each one carries the whole conversation and Anthropic holds no thread state.
function withoutMessageThreads(model) {
  if (model?.api !== 'anthropic-messages' || model.compat?.supportsMessageThreads === false) return model;
  return { ...model, compat: { ...model.compat, supportsMessageThreads: false } };
}

class AgentProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AgentProviderError';
    this.code = code;
  }
}

function requireIdentifier(value, field) {
  const hasControlCharacter =
    typeof value === 'string' &&
    [...value].some((character) => {
      const code = character.codePointAt(0);
      return code <= 31 || code === 127;
    });
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 200 ||
    hasControlCharacter
  ) {
    throw new AgentProviderError('AGENT_PROVIDER_INVALID', `${field} is invalid`);
  }
  return value;
}

function normalizeOllamaBaseUrl(value = OLLAMA_DEFAULT_BASE_URL) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Ollama URL must be absolute');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(host) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new AgentProviderError(
      'AGENT_PROVIDER_INVALID',
      'Ollama must use an uncredentialed loopback HTTP URL'
    );
  }
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '') || ''}/v1`.replace('/v1/v1', '/v1');
  return parsed.toString().replace(/\/$/, '');
}

class AgentProviderResolver {
  constructor(options = {}) {
    if (!options.store) throw new TypeError('AgentProviderResolver requires a provider store');
    if (typeof options.dataDir !== 'string' || !options.dataDir) {
      throw new TypeError('AgentProviderResolver requires a profile data directory');
    }
    this.store = options.store;
    this.dataDir = path.resolve(options.dataDir);
    this.loadSdk = options.loadSdk || loadPiSdk;
    this.fetch = options.fetch || globalThis.fetch;
    this.checkClaudeLogin = options.checkClaudeLogin || checkClaudeLogin;
    this.discoverClaudeModels = options.discoverClaudeModels || discoverClaudeModels;
    this.claudeCatalog = null;
    this.claudeCatalogPending = null;
    this.catalog =
      options.catalog || new ProviderCatalog({ dataDir: this.dataDir, fetch: options.fetch });
    if (typeof this.store.createCredentialStore !== 'function') {
      throw new TypeError('AgentProviderResolver requires an app-owned credential store');
    }
    this.credentials = this.store.createCredentialStore();
    this.credentialBindings = new WeakMap();
    // connectionId -> Map(previous revision -> refreshed revision) for OAuth
    // refreshes written by one of Freedom's own runtimes, so sibling runtimes on
    // the same subscription can follow them instead of reporting a changed connection.
    this.credentialRefreshes = new Map();
    this.assertEnabled = options.assertEnabled || (() => {});
    this.featureSignal = options.featureSignal || (() => undefined);
  }

  getStatus() {
    return this.store.getPublicStatus();
  }

  async getClaudeModels() {
    this.assertEnabled();
    if (this.claudeCatalog?.expiresAt > Date.now()) {
      if (this.claudeCatalog.error) throw this.claudeCatalog.error;
      return this.claudeCatalog.models;
    }
    if (!this.claudeCatalogPending) {
      const enabledSignal = this.featureSignal();
      this.claudeCatalogPending = this.discoverClaudeModels({ signal: enabledSignal }).then(models => {
        enabledSignal?.throwIfAborted();
        this.assertEnabled();
        this.claudeCatalog = { models, expiresAt: Date.now() + 5 * 60_000 };
        return models;
      }).catch(error => {
        if (enabledSignal?.aborted) throw error;
        // A slow bridge is transient and its message says "Try again", so the
        // next call must run discovery afresh; callers already waiting on this
        // attempt still share its error.
        if (error.code === 'AGENT_CLAUDE_BRIDGE_TIMEOUT') throw error;
        // Configuration conflicts and an outdated CLI need a user change first,
        // so a short cache keeps repeated pickers from relaunching Claude.
        if (['AGENT_CLAUDE_CONFIGURATION', 'AGENT_CLAUDE_VERSION'].includes(error.code)) {
          this.claudeCatalog = { error, expiresAt: Date.now() + 30_000 };
          throw error;
        }
        // No CLI/login or discovery unavailable: honest alias labels, never a
        // guessed/stale version, and no failure of unrelated provider pickers.
        this.claudeCatalog = { models: CLAUDE_MODELS, expiresAt: Date.now() + 30_000 };
        return CLAUDE_MODELS;
      }).finally(() => { this.claudeCatalogPending = null; });
    }
    return this.claudeCatalogPending;
  }

  async getCatalog() {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    // Starting Claude may run organization-managed automation. Listing other
    // providers must not launch an unconnected Claude installation.
    const claudeConnected = this.getStatus().connections.some(connection => connection.providerId === CLAUDE_PROVIDER_ID && connection.organizationPolicyAcknowledged === true);
    const [runtime, claudeModels] = await Promise.all([this.#createRuntime(),
      claudeConnected ? this.getClaudeModels().catch(() => CLAUDE_MODELS) : CLAUDE_MODELS]);
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    const catalogProviders = [
      ...Object.entries(HOSTED_PROVIDERS).map(([providerId, name]) => ({
        providerId,
        name,
        authType: 'api_key',
      })),
      ...Object.entries(SUBSCRIPTION_PROVIDERS).map(([providerId, name]) => ({
        providerId,
        name,
        authType: 'subscription',
      })),
    ];
    const result = catalogProviders.map(({ providerId, name, authType }) => ({
      providerId,
      name,
      authType,
      defaultModelId: providerId === CLAUDE_PROVIDER_ID ? 'sonnet' : providerId === 'openai-chatgpt' ? 'gpt-6.1-sol' : runtimeProviderId(providerId) === 'meta' ? 'muse-spark-1.3' : undefined,
      group: PROVIDER_DEFINITIONS[providerId].group,
      privacy: PROVIDER_DEFINITIONS[providerId].privacy,
      policies: PROVIDER_DEFINITIONS[providerId].policies || [],
      canRefresh: providerId === CLAUDE_PROVIDER_ID || Boolean(PROVIDER_DEFINITIONS[providerId].catalogUrl),
      updatedAt: this.catalog.get(providerId).updatedAt || null,
      models: (providerId === CLAUDE_PROVIDER_ID ? claudeModels : runtime.getModels(runtimeProviderId(providerId)))
        .filter(
          (model) =>
            !this.catalog.get(providerId).updatedAt ||
            this.catalog.get(providerId).models.some((item) => item.id === model.id)
        )
        .map((model) => ({
          id: model.id,
          name: model.name,
          reasoning: model.reasoning === true,
          contextWindow: model.contextWindow,
          vision: model.input?.includes('image') === true,
          ...this.catalog.get(providerId).models.find((candidate) => candidate.id === model.id),
        })),
    }));
    for (const connection of this.getStatus().connections.filter(c => c.kind === 'compatible')) {
      result.push({ providerId: connection.providerId, name: connection.name, authType: 'compatible', group: 'Custom connections',
        canRefresh: true, updatedAt: connection.updatedAt, privacy: 'Requests go to your configured endpoint. Retention and privacy guarantees are unknown.',
        models: connection.models, defaultModelId: connection.modelId });
    }
    return result;
  }

  async configureCompatible(input) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const providerId = input.providerId === 'openai-compatible' ? `custom-${randomUUID()}` : input.providerId;
    if (!isCompatibleId(providerId) || !cleanText(input.name, 80)) throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Invalid custom connection');
    const previous = this.store.getSelection(providerId);
    if (input.providerId !== 'openai-compatible' && previous?.kind !== 'compatible') throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Unknown connection');
    const baseUrl = normalizeCompatibleUrl(input.baseUrl);
    if (previous && previous.baseUrl !== baseUrl) throw new AgentProviderError('AGENT_CUSTOM_ENDPOINT_IMMUTABLE', 'Add a new connection for a different endpoint');
    const apiKey = input.clearApiKey === true ? '' : input.apiKey || previous?.apiKey || '';
    if (typeof apiKey !== 'string' || apiKey.length > 16384 || /[\r\n]/.test(apiKey)) throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Invalid key');
    const models = input.models?.length ? normalizeCompatibleModels(input.models) : await discoverCompatibleModels(baseUrl, apiKey, this.fetch);
    const modelId = models.some(m => m.id === input.modelId) ? input.modelId : models.some(m => m.id === previous?.modelId) ? previous.modelId : models[0].id;
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    this.store.saveCompatible({ providerId, baseUrl, apiKey, name: input.name, models, modelId });
    return this.getStatus();
  }

  async configureHosted(input = {}) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    if (input.kind === 'compatible') return this.configureCompatible(input);
    const providerId = requireIdentifier(input.providerId, 'providerId');
    const modelId = requireIdentifier(input.modelId, 'modelId');
    if (!Object.hasOwn(HOSTED_PROVIDERS, providerId)) {
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Hosted provider is not supported');
    }
    if (
      typeof input.apiKey !== 'string' ||
      input.apiKey.length > 16_384 ||
      (input.apiKey && input.apiKey !== input.apiKey.trim())
    ) {
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Provider API key is invalid');
    }
    const apiKey = input.apiKey || this.store.getSelection(providerId)?.apiKey;
    if (!apiKey)
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Provider API key is invalid');
    const runtime = await this.#createRuntime();
    if (!runtime.getModel(runtimeProviderId(providerId), modelId)) {
      throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not available');
    }
    const privacyPolicy = input.privacyPolicy;
    if (
      privacyPolicy !== undefined &&
      !(PROVIDER_DEFINITIONS[providerId].policies || [['standard']]).some(
        ([id]) => id === privacyPolicy
      )
    ) {
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Privacy policy is invalid');
    }
    this.#assertModelPolicy(providerId, modelId, privacyPolicy);
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    this.store.saveHosted({
      providerId,
      modelId,
      apiKey,
      ...(privacyPolicy !== undefined && { privacyPolicy }),
    });
    return this.getStatus();
  }

  async configureOllama(input = {}, { activate = true } = {}) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const baseUrl = normalizeOllamaBaseUrl(input.baseUrl);
    const previous = this.getStatus().connections?.find((connection) => connection.providerId === 'ollama');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    let modelIds;
    let models;
    try {
      const response = await this.fetch(`${baseUrl.slice(0, -3)}/api/tags`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, enabledSignal].filter(Boolean)),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error('Ollama discovery failed');
      const maxBytes = 1024 * 1024;
      if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Response too large');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) throw new Error('Response too large');
        chunks.push(Buffer.from(chunk));
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(data.models)) throw new Error('Missing models');
      modelIds = [...new Set(data.models.map((model) => requireIdentifier(model?.name, 'model name')))];
      const digests = new Map(data.models.map(model => [model.name,
        typeof model.digest === 'string' && /^[a-f\d]{64}$/i.test(model.digest) ? model.digest.toLowerCase() : undefined]));
      if (modelIds.length > 128) {
        throw new AgentProviderError('AGENT_OLLAMA_MODEL_LIMIT', 'Ollama model list exceeds the supported limit');
      }
      // Bound concurrency so a large local library does not flood Ollama.
      enabledSignal?.throwIfAborted();
      models = new Array(modelIds.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, modelIds.length) }, async () => {
        while (next < modelIds.length) {
          const index = next++;
          models[index] = await describeOllamaModel(this.fetch, baseUrl, modelIds[index],
            AbortSignal.any([controller.signal, enabledSignal].filter(Boolean))).catch(() => {
            enabledSignal?.throwIfAborted();
            return { id: modelIds[index] };
          });
          const digest = digests.get(modelIds[index]);
          if (digest) {
            const old = previous?.baseUrl === baseUrl && previous.models?.find(model => model.id === modelIds[index]);
            // Keep check results only for the identical installed model bytes.
            if (models[index].tools === undefined && old?.digest === digest && typeof old.tools === 'boolean') {
              models[index].tools = old.tools;
            }
            models[index].digest = digest;
          }
        }
      }));
    } catch (error) {
      enabledSignal?.throwIfAborted();
      if (error.code === 'AGENT_OLLAMA_MODEL_LIMIT') throw error;
      throw new AgentProviderError('AGENT_OLLAMA_DISCOVERY_FAILED', 'Could not discover Ollama models');
    } finally {
      controller.abort();
      clearTimeout(timeout);
    }
    if (!modelIds.length) {
      throw new AgentProviderError('AGENT_OLLAMA_NO_MODELS', 'No installed Ollama models');
    }
    const preferred = input.modelId || (previous?.baseUrl === baseUrl ? previous.modelId : undefined);
    const eligible = models.filter(model => model.tools !== false);
    const modelId = eligible.some(model => model.id === preferred) ? preferred :
      eligible.find(model => model.tools === true)?.id || eligible[0]?.id || modelIds[0];
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    this.store.saveOllama({ modelId, modelIds, models, baseUrl, activate: activate && eligible.length > 0 });
    return this.getStatus();
  }

  async loginSubscription(input = {}, interaction) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const providerId = requireIdentifier(input.providerId, 'providerId');
    const modelId = requireIdentifier(input.modelId, 'modelId');
    if (!Object.hasOwn(SUBSCRIPTION_PROVIDERS, providerId)) {
      throw new AgentProviderError(
        'AGENT_PROVIDER_INVALID',
        'Subscription provider is not supported'
      );
    }
    if (providerId === CLAUDE_PROVIDER_ID) {
      await this.checkClaudeLogin({ signal: interaction?.signal });
      this.claudeCatalog = null;
      if (!(await this.getClaudeModels()).some(model => model.id === modelId)) throw new AgentProviderError('AGENT_MODEL_INVALID', 'Choose a supported Claude model');
      interaction?.signal?.throwIfAborted();
      enabledSignal?.throwIfAborted();
      this.assertEnabled();
      this.store.saveSubscription({ providerId, modelId });
      return this.getStatus();
    }
    if (this.store.isEncryptionAvailable() !== true) {
      throw new AgentProviderError(
        'AGENT_SECURE_STORAGE_UNAVAILABLE',
        'Secure credential storage is unavailable'
      );
    }
    if (
      !interaction ||
      typeof interaction.prompt !== 'function' ||
      typeof interaction.notify !== 'function'
    ) {
      throw new AgentProviderError(
        'AGENT_PROVIDER_INVALID',
        'Provider login interaction is invalid'
      );
    }
    const runtime = await this.#createRuntime(providerId, { login: true });
    if (!runtime.getModel(runtimeProviderId(providerId), modelId)) {
      throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not available');
    }
    if (providerId === 'openai-chatgpt') {
      const provider = runtime.getProvider('openai');
      runtime.registerNativeProvider({ ...provider,
        auth: { ...provider.auth, oauth: { ...provider.auth.oauth, login: loginChatGPT } },
      });
    }
    await runtime.login(runtimeProviderId(providerId), 'oauth', interaction,
      providerId === 'openai-chatgpt' ? { getDeviceId: () => this.store.getDeviceId() } : undefined);
    try {
      enabledSignal?.throwIfAborted();
      this.assertEnabled();
      this.store.saveSubscription({ providerId, modelId });
    } catch (error) {
      await runtime.logout(runtimeProviderId(providerId)).catch(() => {});
      throw error;
    }
    return this.getStatus();
  }

  async selectModel(input = {}) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const providerId = requireIdentifier(input.providerId, 'providerId');
    const modelId = requireIdentifier(input.modelId, 'modelId');
    const connection = this.getStatus().connections.find(
      (candidate) => candidate.providerId === providerId
    );
    if (!connection) {
      throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not configured');
    }
    if (providerId === CLAUDE_PROVIDER_ID && connection.organizationPolicyAcknowledged !== true) throw new AgentProviderError('AGENT_CLAUDE_RECONNECT_REQUIRED', 'Reconnect Claude in Settings → AI → Models & providers to review how organization policies apply.');
    if (providerId === 'ollama') {
      if (!(connection.modelIds || [connection.modelId]).includes(modelId)) {
        throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not installed');
      }
      await this.#checkOllamaModel(connection, modelId);
    }
    if (providerId === CLAUDE_PROVIDER_ID && !(await this.getClaudeModels()).some(model => model.id === modelId)) throw new AgentProviderError('AGENT_MODEL_INVALID', 'Choose a supported Claude model');
    if (connection.kind === 'compatible' && !connection.models.some(m => m.id === modelId)) throw new AgentProviderError('AGENT_MODEL_INVALID', 'Choose a configured model');
    if (providerId !== 'ollama' && providerId !== CLAUDE_PROVIDER_ID && connection.kind !== 'compatible') {
      const runtime = await this.#createRuntime();
      if (!runtime.getModel(runtimeProviderId(providerId), modelId)) {
        throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not available');
      }
    }
    this.#assertModelPolicy(providerId, modelId);
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    this.store.select(providerId, modelId);
    return this.getStatus();
  }

  removeProvider(input = {}) {
    const providerId = requireIdentifier(input.providerId, 'providerId');
    this.store.remove(providerId);
    return this.getStatus();
  }

  clear() {
    this.store.clear();
    return this.getStatus();
  }

  async refreshModels(input = {}) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const providerId = requireIdentifier(input.providerId, 'providerId');
    if (isCompatibleId(providerId)) {
      const previous = this.store.getSelection(providerId);
      if (previous?.kind !== 'compatible') throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Unknown connection');
      const discovered = await discoverCompatibleModels(previous.baseUrl, previous.apiKey, this.fetch);
      // Preserve manual entries, per-model settings, favourites and the selected model.
      const models = [...previous.models, ...discovered.filter(m => !previous.models.some(old => old.id === m.id))];
      enabledSignal?.throwIfAborted();
      this.assertEnabled();
      this.store.saveCompatible({ ...previous, models, activate: false });
      return this.getCatalog();
    }
    if (providerId === CLAUDE_PROVIDER_ID) {
      await this.claudeCatalogPending;
      this.claudeCatalog = null;
      return this.getCatalog();
    }
    if (providerId === 'ollama') {
      const connection = this.getStatus().connections?.find((item) => item.providerId === 'ollama');
      if (!connection) throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Connect Ollama before refreshing models');
      await this.configureOllama({ baseUrl: connection.baseUrl }, { activate: false });
      return this.getCatalog();
    }
    let apiKey;
    if (input.apiKey !== undefined && input.apiKey !== '') {
      if (
        typeof input.apiKey !== 'string' ||
        input.apiKey.length > 16_384 ||
        input.apiKey !== input.apiKey.trim()
      ) {
        throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Provider API key is invalid');
      }
      apiKey = input.apiKey;
    } else if (PROVIDER_DEFINITIONS[providerId]?.catalogKey) {
      apiKey = this.store.getSelection(providerId)?.apiKey;
    }
    const runtime = await this.#createRuntime();
    const options = { knownModels: runtime.getModels(providerId) };
    if (providerId === 'openai-codex') {
      if (!this.store.getSelection(providerId)) throw new AgentProviderError('AGENT_CATALOG_KEY_REQUIRED', 'Connect ChatGPT first');
      // Resolve through the app-owned OAuth store so expired tokens are refreshed.
      let auth;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try { auth = await runtime.getAuth(providerId, { signal: AbortSignal.any([controller.signal, enabledSignal].filter(Boolean)) }); }
      catch { throw new AgentProviderError('AGENT_CATALOG_AUTH_FAILED', 'Could not resolve ChatGPT account'); }
      finally { clearTimeout(timeout); }
      apiKey = auth?.auth?.apiKey;
      try {
        const payload = JSON.parse(Buffer.from(apiKey.split('.')[1], 'base64url').toString('utf8'));
        options.accountId = payload['https://api.openai.com/auth']?.chatgpt_account_id;
      } catch { /* Malformed credentials produce the same safe auth error. */ }
      if (!options.accountId) throw new AgentProviderError('AGENT_CATALOG_AUTH_FAILED', 'Could not resolve ChatGPT account');
    }
    await this.catalog.refresh(providerId, apiKey, options);
    return this.getCatalog();
  }

  setPreferences(input = {}) {
    const providerId = requireIdentifier(input.providerId, 'providerId');
    const connection = this.getStatus().connections.find((item) => item.providerId === providerId);
    const definition = PROVIDER_DEFINITIONS[providerId] || (connection?.kind === 'compatible' ? { policies: [] } : undefined);
    if (!definition || !connection)
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Provider is not connected');
    const patch = {};
    if (input.privacyPolicy !== undefined) {
      if (!(definition.policies || [['standard']]).some(([id]) => id === input.privacyPolicy)) {
        throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Privacy policy is invalid');
      }
      patch.privacyPolicy = input.privacyPolicy;
    }
    if (input.favoriteModelIds !== undefined) {
      if (!Array.isArray(input.favoriteModelIds) || input.favoriteModelIds.length > 128) {
        throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Favorites are invalid');
      }
      patch.favoriteModelIds = [
        ...new Set(input.favoriteModelIds.map((id) => requireIdentifier(id, 'modelId'))),
      ];
    }
    this.assertEnabled();
    this.store.savePreferences(providerId, patch);
    return this.getStatus();
  }

  #assertModelPolicy(providerId, modelId, policy) {
    const connection = this.getStatus().connections.find((item) => item.providerId === providerId);
    const metadata = this.catalog.get(providerId).models.find((model) => model.id === modelId);
    const requirement = policy ?? connection?.privacyPolicy;
    const entry = this.catalog.get(providerId);
    if (
      (CUSTOM_PROVIDERS.has(providerId) || metadata || entry.updatedAt) &&
      !modelAllowed(metadata, requirement)
    ) {
      throw new AgentProviderError(
        'AGENT_MODEL_POLICY',
        'Model is unavailable or does not meet the selected privacy policy'
      );
    }
    if (
      ['private', 'tee'].includes(requirement) &&
      (!entry.updatedAt || Date.now() - entry.updatedAt > 86_400_000)
    ) {
      throw new AgentProviderError(
        'AGENT_CATALOG_EXPIRED',
        'Refresh the model catalog to check its privacy classification'
      );
    }
  }

  #enforceRequestPolicy(runtime, providerId) {
    if (!['openrouter', 'venice', 'near-ai'].includes(providerId)) return;
    // Capability is explicit catalog metadata, never inferred from a model name.
    runtime.supportsClassifierSchema = model => model.provider === providerId &&
      this.catalog.get(providerId).models.some(entry => entry.id === model.id && entry.jsonSchema === true);
    for (const method of ['stream', 'streamSimple']) {
      if (typeof runtime[method] !== 'function') continue;
      const original = runtime[method].bind(runtime);
      runtime[method] = (model, context, options = {}) =>
        original(model, context, {
          ...options,
          onPayload: async (payload, requestModel) => {
            const result = await options.onPayload?.(payload, requestModel);
            const connection = this.getStatus().connections.find(
              (item) => item.providerId === providerId
            );
            if (!connection || model.provider !== providerId)
              throw new AgentProviderError('AGENT_MODEL_POLICY', 'Provider connection changed');
            this.#assertModelPolicy(providerId, model.id);
            const body = { ...(result || payload), model: model.id };
            if (providerId === 'openrouter' && (options.requireZeroRetention ?? (connection.privacyPolicy === 'zdr'))) {
              body.provider = {
                ...body.provider,
                zdr: true,
                data_collection: 'deny',
                require_parameters: true,
              };
              body.plugins = [];
              delete body.models;
              delete body.route;
            }
            if (providerId === 'venice')
              body.venice_parameters = {
                include_venice_system_prompt: false,
                enable_web_search: 'off',
                enable_web_scraping: false,
                enable_x_search: false,
              };
            return body;
          },
        });
    }
  }

  async #checkOllamaModel(connection, modelId) {
    const baseUrl = normalizeOllamaBaseUrl(connection.baseUrl);
    requireIdentifier(modelId, 'modelId');
    const enabledSignal = this.featureSignal();
    let model = connection.models?.find(item => item.id === modelId);
    let current;
    try {
      current = await describeOllamaModel(this.fetch, baseUrl, modelId,
        AbortSignal.any([AbortSignal.timeout(5000), enabledSignal].filter(Boolean)));
    } catch {
      enabledSignal?.throwIfAborted();
      // An unavailable metadata endpoint is not proof of incompatibility.
    }
    enabledSignal?.throwIfAborted();
    this.assertEnabled();
    if (typeof current?.tools === 'boolean') {
      model = current;
      this.store.updateOllamaModel(baseUrl, modelId, current.tools);
    }
    if (model?.tools === false) throw toolsUnsupported();
  }

  #trackOllamaRejections(runtime, selection) {
    let recorded = false;
    const record = value => {
      if (recorded) return;
      const error = value?.stopReason === 'error' ? value.errorMessage : value instanceof Error ? value : null;
      if (!error || classifyProviderFailure(error).category !== PROVIDER_FAILURE_CATEGORIES.TOOLS_UNSUPPORTED) return;
      try {
        const current = this.store.getSelection('ollama');
        const oldDigest = selection.models?.find(model => model.id === selection.modelId)?.digest;
        const newDigest = current?.models?.find(model => model.id === selection.modelId)?.digest;
        if (current?.baseUrl !== selection.baseUrl || oldDigest !== newDigest) return;
        this.store.updateOllamaModel(selection.baseUrl, selection.modelId, false);
        recorded = true;
      } catch { /* Optional capability caching must not replace the provider's original failure. */ }
    };
    for (const method of ['stream', 'streamSimple', 'complete', 'completeSimple']) {
      if (typeof runtime[method] !== 'function') continue;
      const original = runtime[method].bind(runtime);
      runtime[method] = (model, ...args) => {
        if (model?.provider !== 'ollama' || model.id !== selection.modelId) return original(model, ...args);
        try {
          const output = original(model, ...args);
          // Observing the final result does not consume or replace stream events.
          if (typeof output?.result === 'function') void Promise.resolve(output.result()).then(record, record);
          else if (typeof output?.then === 'function') return output.then(value => { record(value); return value; }, error => { record(error); throw error; });
          return output;
        } catch (error) { record(error); throw error; }
      };
    }
  }

  async testConnection(input = {}) {
    this.assertEnabled();
    const enabledSignal = this.featureSignal();
    const providerId = requireIdentifier(input.providerId, 'providerId');
    const modelId = requireIdentifier(input.modelId, 'modelId');
    if (providerId === 'ollama') {
      const selection = this.store.getSelection(providerId);
      const connection = this.getStatus().connections.find(item => item.providerId === providerId);
      if (!selection || !(connection?.modelIds || [connection?.modelId]).includes(modelId)) {
        throw new AgentProviderError('AGENT_MODEL_INVALID', 'Selected model is not installed');
      }
      const baseUrl = normalizeOllamaBaseUrl(selection.baseUrl);
      const signal = AbortSignal.any([AbortSignal.timeout(45_000), enabledSignal].filter(Boolean));
      const startedAt = Date.now();
      try {
        const result = await checkOllamaTools(this.fetch, baseUrl, modelId, signal);
        enabledSignal?.throwIfAborted();
        this.assertEnabled();
        this.store.updateOllamaModel(baseUrl, modelId, true);
        return { elapsedMs: Date.now() - startedAt, ...result };
      } catch (error) {
        enabledSignal?.throwIfAborted();
        this.assertEnabled();
        if (error.code === 'AGENT_OLLAMA_TOOLS_UNSUPPORTED') {
          this.store.updateOllamaModel(baseUrl, modelId, false);
          throw error;
        }
        throw new AgentProviderError('AGENT_OLLAMA_CHECK_FAILED', 'Could not verify tool support. Retry the check or choose another model.');
      }
    }
    const { model, modelRuntime } = await this.resolveModel({ providerId, modelId });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), isCompatibleId(providerId) ? 45000 : 20_000);
    const startedAt = Date.now();
    try {
      if (isCompatibleId(providerId)) {
        const result = await testCompatibleConnection(model, modelRuntime, AbortSignal.any([controller.signal, enabledSignal].filter(Boolean)));
        return { elapsedMs: Date.now() - startedAt, ...result };
      }
      const response = await modelRuntime.completeSimple(
        model,
        {
          messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
        },
        { signal: AbortSignal.any([controller.signal, enabledSignal].filter(Boolean)), maxTokens: 32, maxRetries: 0, timeoutMs: 20_000 }
      );
      if (response.stopReason === 'length') {
        return { elapsedMs: Date.now() - startedAt, outcome: 'token_limit' };
      }
      if (
        ['error', 'aborted'].includes(response.stopReason) ||
        !response.content?.some((item) => item.type === 'text' && item.text.trim())
      ) {
        throw new AgentProviderError('AGENT_PROVIDER_TEST_FAILED', 'Test prompt failed');
      }
      return { elapsedMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timeout);
    }
  }

  async resolveModel(input) {
    this.assertEnabled();
    this.featureSignal()?.throwIfAborted();
    const saved = this.store.getSelection(input?.providerId);
    const selection = saved && { ...saved, ...(input?.modelId && { modelId: input.modelId }) };
    if (!selection) {
      throw new AgentProviderError('AGENT_MODEL_UNAVAILABLE', 'No agent model is configured');
    }
    if (selection.kind === 'compatible') {
      const resolved = await resolveCompatible(selection, await this.#createRuntime(), this.fetch, () => this.store.getSelection(selection.providerId));
      resolved.modelRuntime.connectionIsCurrent = () => this.store.getSelection(selection.providerId)?.baseUrl === selection.baseUrl;
      return resolved;
    }
    if (selection.providerId === CLAUDE_PROVIDER_ID && selection.kind === 'subscription') {
      if (selection.organizationPolicyAcknowledged !== true) throw new AgentProviderError('AGENT_CLAUDE_RECONNECT_REQUIRED', 'Reconnect Claude in Settings → AI → Models & providers to review how organization policies apply.');
      const model = (await this.getClaudeModels()).find(model => model.id === selection.modelId);
      if (!model) throw new AgentProviderError('AGENT_MODEL_INVALID', 'Choose a supported Claude model');
      const executable = await this.checkClaudeLogin();
      const modelRuntime = {
        createFreedomSession: options => createClaudeSession({ ...options, executable }),
        async completeSimple(model, context, options = {}) {
          const sdk = await loadPiSdk();
          const { session } = await createClaudeSession({ sdk, executable, model, customTools: [],
            systemPrompt: 'Respond concisely to the user.' });
          let text = '';
          session.subscribe(event => {
            if (event.type === 'message_update') text += event.assistantMessageEvent?.delta || '';
          });
          const stop = () => { void session.abort(); };
          options.signal?.addEventListener('abort', stop, { once: true });
          try {
            options.signal?.throwIfAborted();
            await session.prompt(context.messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n'));
            return { content: [{ type: 'text', text }], stopReason: 'stop' };
          } finally { options.signal?.removeEventListener('abort', stop); await session.dispose(); }
        },
      };
      this.bindConnection(modelRuntime, selection);
      return { model: { ...model }, modelRuntime, thinkingLevel: 'medium' };
    }
    if (selection.kind === 'hosted' && !Object.hasOwn(HOSTED_PROVIDERS, selection.providerId)) {
      throw new AgentProviderError('AGENT_PROVIDER_INVALID', 'Hosted provider is not supported');
    }
    // Older catalogs do not carry attestation/encryption capabilities. Refresh that public
    // metadata once, without guessing capabilities from an e2ee/tee model name.
    const cachedModel = this.catalog.get(selection.providerId).models.find(entry => entry.id === selection.modelId);
    if (CUSTOM_PROVIDERS.has(selection.providerId) && typeof this.catalog.refresh === 'function' &&
        (cachedModel?.attestation === undefined || (selection.providerId === 'venice' && cachedModel?.e2ee === undefined))) {
      try { await this.catalog.refresh(selection.providerId, selection.apiKey); }
      catch { /* Existing catalog policy still applies; missing evidence stays unknown. */ }
    }
    const privacyModel = this.catalog.get(selection.providerId).models.find(entry => entry.id === selection.modelId);
    if (selection.providerId === 'venice' && privacyModel?.attestation === true && privacyModel.e2ee === undefined) {
      throw new AgentProviderError('AGENT_CATALOG_UNAVAILABLE',
        'Could not refresh this model’s encryption capabilities. Refresh the Venice models and try again. No messages were sent.');
    }
    if (selection.kind === 'ollama') await this.#checkOllamaModel(selection, selection.modelId);
    const runtime = await this.#createRuntime(selection.providerId);
    if (selection.kind === 'hosted') {
      await runtime.setRuntimeApiKey(selection.providerId, selection.apiKey);
    } else if (selection.kind === 'ollama') {
      runtime.registerProvider('ollama', {
        name: 'Ollama',
        baseUrl: selection.baseUrl,
        api: 'openai-completions',
        models: [
          {
            id: selection.modelId,
            name: selection.modelId,
            reasoning: false,
            input: ['text'],
            cost: ZERO_COST,
            contextWindow: 128_000,
            maxTokens: 16_384,
            compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
          },
        ],
      });
      await runtime.setRuntimeApiKey('ollama', 'ollama');
      this.#trackOllamaRejections(runtime, selection);
    } else if (selection.kind === 'subscription') {
      const credential = await this.credentials.read(selection.providerId);
      if (!credential) {
        throw new AgentProviderError(
          'AGENT_CREDENTIAL_UNAVAILABLE',
          'The saved provider credential is unavailable'
        );
      }
      // Provider registration also queues a full availability refresh. Finish a
      // full pass here so a concurrent pass cannot invalidate a narrower check.
      await runtime.refresh({ allowNetwork: false });
      if (!runtime.hasConfiguredAuth(runtimeProviderId(selection.providerId))) {
        throw new AgentProviderError(
          'AGENT_PROVIDER_AUTH_UNAVAILABLE',
          'The model provider did not accept the saved credential'
        );
      }
    }
    const model = runtime.getModel(runtimeProviderId(selection.providerId), selection.modelId);
    if (!model) {
      throw new AgentProviderError(
        'AGENT_MODEL_UNAVAILABLE',
        'Configured agent model is unavailable'
      );
    }
    this.#assertModelPolicy(selection.providerId, selection.modelId);
    this.#enforceRequestPolicy(runtime, selection.providerId);
    runtime.privacyDescriptor = requestModel => {
      const entry = this.catalog.get(selection.providerId).models.find(item => item.id === requestModel.id);
      return { providerId: selection.providerId, claim: entry?.privacy || 'unknown', e2ee: entry?.e2ee === true || entry?.privacy === 'e2ee',
        attestation: requestModel.provider === model.provider &&
          (entry?.attestation === true || (entry?.attestation === undefined && entry?.privacy === 'tee')) };
    };
    runtime.checkPrivacyAttestation = (requestModel, signal) => {
      if (!runtime.privacyDescriptor(requestModel).attestation) return Promise.resolve({ status: 'unsupported' });
      const current = this.store.getSelection(selection.providerId);
      if (!current?.apiKey) return Promise.resolve({ status: 'unavailable' });
      return checkProviderAttestation({ providerId: selection.providerId, modelId: requestModel.id,
        apiKey: current.apiKey, signal, fetchImpl: this.fetch });
    };
    runtime.fetchPrivacyRequest = (requestModel, input, options, tracking) => {
      runtime.assertConnectionCurrent?.();
      const current = this.store.getSelection(selection.providerId);
      const fetchRequest = selection.providerId === 'venice' ? fetchVeniceEncrypted : fetchNearWithEvidence;
      return fetchRequest({ input, options, modelId: requestModel.id, encrypt: true,
        apiKey: current?.apiKey, ...tracking });
    };
    this.bindConnection(runtime, selection);
    return {
      model,
      modelRuntime: runtime,
      ...(runtimeProviderId(selection.providerId) !== selection.providerId && { connectionProviderId: selection.providerId }),
      thinkingLevel: selection.kind === 'subscription' || model.id === 'gpt-6-astra' ? 'medium' : 'off',
    };
  }

  bindConnection(runtime, selection) {
    const binding = this.credentialBindings.get(runtime);
    const current = () => {
      try {
        const saved = this.store.getSelection(selection.providerId);
        return Boolean(saved && saved.kind === selection.kind && saved.apiKey === selection.apiKey && saved.baseUrl === selection.baseUrl &&
          (selection.kind !== 'subscription' || !binding || binding.current()));
      } catch { return false; }
    };
    runtime.connectionIsCurrent = current;
    runtime.assertConnectionCurrent = () => {
      if (!current()) throw new AgentProviderError('AGENT_MODEL_UNAVAILABLE', 'The provider connection changed. Reopen this conversation to reconnect.');
    };
    for (const method of ['stream', 'streamSimple', 'complete', 'completeSimple', 'createFreedomSession']) {
      if (typeof runtime[method] !== 'function') continue;
      runtime[method] = new Proxy(runtime[method], { apply: (original, _receiver, args) => {
        runtime.assertConnectionCurrent();
        if (method === 'createFreedomSession') return Reflect.apply(original, runtime, args);
        const [model, context, options = {}] = args;
        return Reflect.apply(original, runtime, [withoutMessageThreads(model), context, { ...options,
          onPayload: (...values) => { runtime.assertConnectionCurrent(); return options.onPayload?.(...values); },
          fetch: (...values) => { runtime.assertConnectionCurrent(); return (options.fetch || this.fetch)(...values); },
        }]);
      } });
    }
  }

  #recordCredentialRefresh(connectionId, previous, next) {
    if (!previous || !next || previous === next) return;
    const refreshes = this.credentialRefreshes.get(connectionId) || new Map();
    refreshes.delete(previous);
    refreshes.set(previous, next);
    while (refreshes.size > MAX_TRACKED_CREDENTIAL_REFRESHES) refreshes.delete(refreshes.keys().next().value);
    this.credentialRefreshes.set(connectionId, refreshes);
  }

  async #createRuntime(connectionId, { login = false } = {}) {
    // Keep subscription credentials separate while retaining native Pi transport identities.
    const nativeId = runtimeProviderId(connectionId);
    let revision = this.store.getCredentialRevision?.(connectionId);
    let revoked = false;
    const current = () => {
      if (revoked) return false;
      const latest = this.store.getCredentialRevision?.(connectionId);
      // Adopt token refreshes another Freedom runtime made from this revision. A
      // login, disconnect or any write Freedom did not make as a refresh has no
      // entry here and still invalidates the runtime.
      const refreshes = this.credentialRefreshes.get(connectionId);
      for (let hops = 0; revision !== latest && refreshes?.has(revision) && hops <= refreshes.size; hops += 1)
        revision = refreshes.get(revision);
      return latest === revision;
    };
    const assertCurrent = () => {
      if (!current()) {
        revoked = true;
        throw new AgentProviderError('AGENT_MODEL_UNAVAILABLE', 'The provider connection changed. Reopen this conversation to reconnect.');
      }
    };
    const mapped = id => id === nativeId ? connectionId : id;
    const guardedOptions = (id, options) => mapped(id) === connectionId
      ? { ...options, assertCurrent, onChanged: value => {
        if (!login) this.#recordCredentialRefresh(connectionId, revision, value);
        revision = value;
      } } : options;
    const credentials = connectionId ? {
      read: (id, options) => { if (mapped(id) === connectionId) assertCurrent(); return this.credentials.read(mapped(id), options); },
      list: async options => (await this.credentials.list(options)).map(entry =>
        ({ ...entry, providerId: entry.providerId === connectionId ? nativeId : entry.providerId })),
      modify: (id, update, options) => this.credentials.modify(mapped(id), update, guardedOptions(id, options)),
      delete: (id, options) => this.credentials.delete(mapped(id), guardedOptions(id, options)),
    } : this.credentials;
    const sdk = await this.loadSdk();
    const runtime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      modelsStorePath: path.join(this.dataDir, 'pi-model-cache.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    if (connectionId) this.credentialBindings.set(runtime, { current });
    for (const [providerId, definition] of Object.entries(PROVIDER_DEFINITIONS)) {
      const models = this.catalog.get(providerId).models;
      if (!models.length || (!CUSTOM_PROVIDERS.has(providerId) && !['openrouter', 'openai', 'openai-codex'].includes(providerId)))
        continue;
      runtime.registerProvider(providerId, {
        name: definition.name,
        baseUrl: definition.baseUrl,
        api: providerId === 'openai' ? 'openai-responses' : providerId === 'openai-codex' ? 'openai-codex-responses' : 'openai-completions',
        models: [...runtime.getModels(providerId).filter((model) =>
          ['openai', 'openai-codex'].includes(providerId) && !models.some((entry) => entry.id === model.id)), ...models.map((model) => {
          const bundled = runtime.getModel(providerId, model.id);
          return {
            ...runtimeModel(model),
            ...(['openai', 'openai-codex'].includes(providerId) && { compat: undefined }),
            ...(bundled && {
              compat: bundled.compat,
              api: bundled.api,
              thinkingLevelMap: bundled.thinkingLevelMap,
            }),
          };
        })],
      });
    }
    return runtime;
  }
}

module.exports = {
  HOSTED_PROVIDERS,
  withoutMessageThreads,
  SUBSCRIPTION_PROVIDERS,
  OLLAMA_DEFAULT_BASE_URL,
  AgentProviderError,
  AgentProviderResolver,
  normalizeOllamaBaseUrl,
  requireIdentifier,
};

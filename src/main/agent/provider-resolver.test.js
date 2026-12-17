'use strict';

const {
  OLLAMA_DEFAULT_BASE_URL,
  AgentProviderResolver,
  normalizeOllamaBaseUrl,
} = require('./provider-resolver');

function createRuntime() {
  let configuredSubscription = false;
  const models = new Map([
    ['anthropic/model-a', { provider: 'anthropic', id: 'model-a', name: 'Model A' }],
    ['openai/model-b', { provider: 'openai', id: 'model-b', name: 'Model B' }],
    ['openrouter/model-c', { provider: 'openrouter', id: 'model-c', name: 'Model C' }],
    ['meta/muse-spark-1.3', { provider: 'meta', id: 'muse-spark-1.3', name: 'Muse Spark 1.3', api: 'openai-responses' }],
    [
      'openai-codex/codex-model',
      { provider: 'openai-codex', id: 'codex-model', name: 'Codex Model', reasoning: true },
    ],
  ]);
  return {
    getModels: jest.fn((providerId) =>
      [...models.values()].filter((model) => model.provider === providerId)
    ),
    getModel: jest.fn((providerId, modelId) => models.get(`${providerId}/${modelId}`)),
    setRuntimeApiKey: jest.fn(async () => {}),
    refresh: jest.fn(async ({ providers }) => {
      if (!providers || providers.includes('openai-codex')) configuredSubscription = true;
      return { aborted: false, errors: new Map() };
    }),
    hasConfiguredAuth: jest.fn((providerId) =>
      providerId === 'openai-codex' ? configuredSubscription : true
    ),
    login: jest.fn(async () => ({
      type: 'oauth',
      access: 'access-secret',
      refresh: 'refresh-secret',
      expires: Date.now() + 60_000,
    })),
    logout: jest.fn(async () => {}),
    registerProvider: jest.fn((providerId, config) => {
      for (const model of config.models) {
        models.set(`${providerId}/${model.id}`, { provider: providerId, ...model });
      }
    }),
  };
}

function createResolver(selection = null, options = {}) {
  const runtime = createRuntime();
  const store = {
    isEncryptionAvailable: jest.fn(() => true),
    getPublicStatus: jest.fn(() => ({
      configured: Boolean(selection),
      connections: selection
        ? [
            {
              kind: selection.kind,
              providerId: selection.providerId,
              modelId: selection.modelId,
              baseUrl: selection.baseUrl,
              organizationPolicyAcknowledged: selection.organizationPolicyAcknowledged,
            },
          ]
        : [],
    })),
    getSelection: jest.fn(() => selection),
    saveHosted: jest.fn(),
    saveOllama: jest.fn(),
    updateOllamaModel: jest.fn(),
    saveSubscription: jest.fn(),
    select: jest.fn(),
    remove: jest.fn(),
    createCredentialStore: jest.fn(() => ({
      read: jest.fn(async (providerId) =>
        providerId === 'openai-codex'
          ? {
              type: 'oauth',
              access: 'access-secret',
              refresh: 'refresh-secret',
              expires: Date.now() + 60_000,
            }
          : undefined
      ),
      list: jest.fn(),
      modify: jest.fn(),
      delete: jest.fn(),
    })),
    clear: jest.fn(),
  };
  const sdk = { ModelRuntime: { create: jest.fn(async () => runtime) } };
  return {
    runtime,
    store,
    resolver: new AgentProviderResolver({
      store,
      dataDir: '/profile/agent',
      loadSdk: jest.fn(async () => sdk),
      discoverClaudeModels: jest.fn(async () => require('./claude-cli').CLAUDE_MODELS),
      fetch: jest.fn(async () => new Response('{}', { status: 404 })),
      ...options,
    }),
  };
}

describe('AgentProviderResolver', () => {
  test('subscription runtimes accept their own refresh but reject external credential replacement', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { AgentProviderStore } = require('./provider-store');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-oauth-revision-'));
    try {
      const store = new AgentProviderStore({ dataDir: directory, userDataDir: directory, profileId: 'owned-fixture', safeStorage: {
        isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
      } });
      const credentials = store.createCredentialStore();
      const initial = { type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 60000 };
      await credentials.modify('openai-codex', async () => initial);
      store.saveSubscription({ providerId: 'openai-codex', modelId: 'codex-model' });
      const runtime = createRuntime();
      runtime.completeSimple = jest.fn(async () => ({ content: [] }));
      const create = jest.fn(async () => runtime);
      const resolver = new AgentProviderResolver({ store, dataDir: directory, loadSdk: async () => ({ ModelRuntime: { create } }) });
      const resolved = await resolver.resolveModel({ providerId: 'openai-codex' });
      const boundCredentials = create.mock.calls[0][0].credentials;
      const revision = store.getCredentialRevision('openai-codex');
      expect(revision).toMatch(/^[a-f0-9]{64}$/);
      await boundCredentials.modify('openai-codex', async value => ({ ...value, access: 'fixture-own-refresh' }));
      expect(store.getCredentialRevision('openai-codex')).not.toBe(revision);
      expect(resolved.modelRuntime.connectionIsCurrent()).toBe(true);
      await resolved.modelRuntime.completeSimple(resolved.model, {});
      await credentials.modify('openai-codex', async value => ({ ...value, access: 'fixture-new-login' }));
      expect(resolved.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(() => resolved.modelRuntime.completeSimple(resolved.model, {})).toThrow('provider connection changed');
      const staleUpdate = jest.fn(async () => initial);
      await expect(boundCredentials.modify('openai-codex', staleUpdate)).rejects.toThrow('provider connection changed');
      await expect(boundCredentials.delete('openai-codex')).rejects.toThrow('provider connection changed');
      expect(staleUpdate).not.toHaveBeenCalled();
      expect((await credentials.read('openai-codex')).access).toBe('fixture-new-login');
      expect(runtime.completeSimple).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test('sibling subscription runtimes adopt a Freedom refresh but not a new login or disconnect', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { AgentProviderStore } = require('./provider-store');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-oauth-sibling-'));
    try {
      const store = new AgentProviderStore({ dataDir: directory, userDataDir: directory, profileId: 'owned-fixture', safeStorage: {
        isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
      } });
      const credentials = store.createCredentialStore();
      await credentials.modify('openai-codex', async () => ({ type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 60000 }));
      store.saveSubscription({ providerId: 'openai-codex', modelId: 'codex-model' });
      const runtimes = [];
      const create = jest.fn(async ({ credentials: bound }) => {
        const runtime = createRuntime();
        runtime.completeSimple = jest.fn(async () => ({ content: [] }));
        runtime.login = jest.fn(async () => bound.modify('openai-codex', async () => (
          { type: 'oauth', access: 'fixture-relogin', refresh: 'fixture-relogin-refresh', expires: Date.now() + 60000 })));
        runtimes.push({ runtime, bound });
        return runtime;
      });
      const resolver = new AgentProviderResolver({ store, dataDir: directory, loadSdk: async () => ({ ModelRuntime: { create } }) });
      const chat = await resolver.resolveModel({ providerId: 'openai-codex' });
      const second = await resolver.resolveModel({ providerId: 'openai-codex' });
      // The second chat (or Test connection) refreshes the shared OAuth token twice.
      for (const access of ['fixture-refresh-1', 'fixture-refresh-2'])
        await runtimes[1].bound.modify('openai-codex', async value => ({ ...value, access }));
      expect(chat.modelRuntime.connectionIsCurrent()).toBe(true);
      await chat.modelRuntime.completeSimple(chat.model, {});
      // The live chat can refresh again from the adopted revision, and its sibling follows.
      await runtimes[0].bound.modify('openai-codex', async value => ({ ...value, access: 'fixture-refresh-3' }));
      expect(second.modelRuntime.connectionIsCurrent()).toBe(true);
      expect((await runtimes[1].bound.read('openai-codex')).access).toBe('fixture-refresh-3');

      // A new login through Freedom's own login runtime is not a refresh.
      await resolver.loginSubscription({ providerId: 'openai-codex', modelId: 'codex-model' }, { prompt: jest.fn(), notify: jest.fn() });
      expect(runtimes[2].runtime.login).toHaveBeenCalled();
      expect(chat.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(second.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(() => chat.modelRuntime.completeSimple(chat.model, {})).toThrow('provider connection changed');

      // An external replacement and a sibling's disconnect still invalidate.
      const fresh = await resolver.resolveModel({ providerId: 'openai-codex' });
      const other = await resolver.resolveModel({ providerId: 'openai-codex' });
      await credentials.modify('openai-codex', async value => ({ ...value, access: 'fixture-external' }));
      expect(fresh.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(other.modelRuntime.connectionIsCurrent()).toBe(false);
      const last = await resolver.resolveModel({ providerId: 'openai-codex' });
      const lastSibling = await resolver.resolveModel({ providerId: 'openai-codex' });
      await runtimes.at(-1).bound.delete('openai-codex');
      expect(last.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(lastSibling.modelRuntime.connectionIsCurrent()).toBe(false);
      expect(chat.modelRuntime.completeSimple).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(['removal', 'rotation'])('cached runtimes cannot use credentials after %s', async change => {
    const selection = { kind: 'hosted', providerId: 'openai', modelId: 'model-b', apiKey: 'fixture-old-key' };
    const ctx = createResolver(selection);
    ctx.runtime.completeSimple = jest.fn(async () => ({ content: [] }));
    const { modelRuntime, model } = await ctx.resolver.resolveModel({ providerId: 'openai' });
    await modelRuntime.completeSimple(model, {});
    ctx.store.getSelection.mockReturnValue(change === 'rotation' ? { ...selection, apiKey: 'fixture-new-key' } : null);
    expect(modelRuntime.connectionIsCurrent()).toBe(false);
    expect(() => modelRuntime.completeSimple(model, {})).toThrow('provider connection changed');
    expect(ctx.runtime.completeSimple).toHaveBeenCalledTimes(1);
  });
  test('custom discovery preserves URL paths and manual models avoid requiring discovery', async () => {
    const fetch = jest.fn(async () => new Response(JSON.stringify({ data: [{ id: 'fast' }, { id: 'smart' }] })));
    const { resolver, store } = createResolver(null, { fetch });
    store.saveCompatible = jest.fn();
    await resolver.configureHosted({ kind: 'compatible', providerId: 'openai-compatible', name: 'Gateway', baseUrl: 'https://host.test/proxy/v1/', apiKey: 'fixture' });
    expect(store.saveCompatible).toHaveBeenCalledWith(expect.objectContaining({ providerId: expect.stringMatching(/^custom-/), name: 'Gateway', baseUrl: 'https://host.test/proxy/v1', modelId: 'fast', apiKey: 'fixture' }));
    const firstId = store.saveCompatible.mock.calls[0][0].providerId;
    await resolver.configureHosted({ kind: 'compatible', providerId: 'openai-compatible', name: 'Manual', baseUrl: 'http://localhost:1234/v1', models: [{ id: 'local' }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.saveCompatible.mock.calls[1][0].providerId).not.toBe(firstId);
    expect(store.saveCompatible.mock.calls[1][0].apiKey).toBe('');
  });
  test('custom edits preserve keys only for the same immutable endpoint', async () => {
    const selection = { kind: 'compatible', providerId: 'custom-11111111-1111-4111-8111-111111111111', name: 'Gateway', baseUrl: 'https://host.test/v1', apiKey: 'fixture', modelId: 'fast', models: [{ id: 'fast' }] };
    const { resolver, store } = createResolver(selection);
    store.saveCompatible = jest.fn();
    await expect(resolver.configureCompatible({ ...selection, apiKey: '', baseUrl: 'https://foreign.test/v1' })).rejects.toMatchObject({ code: 'AGENT_CUSTOM_ENDPOINT_IMMUTABLE' });
    expect(store.saveCompatible).not.toHaveBeenCalled();
    await resolver.configureCompatible({ ...selection, apiKey: '', name: 'Renamed' });
    expect(store.saveCompatible.mock.calls[0][0].apiKey).toBe('fixture');
    await resolver.configureCompatible({ ...selection, clearApiKey: true });
    expect(store.saveCompatible.mock.calls[1][0].apiKey).toBe('');
  });
  test('discovers installed Ollama models without a model name or inference', async () => {
    const fetch = jest.fn(async () => new Response(JSON.stringify({ models: [
      { name: 'qwen3:8b' }, { name: 'llama3.2:3b' }, { name: 'qwen3:8b' },
    ] })));
    const { resolver, store } = createResolver(null, { fetch });
    await resolver.configureOllama();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:11434/api/tags', expect.objectContaining({
      method: 'GET', redirect: 'error', signal: expect.any(AbortSignal),
    }));
    expect(store.saveOllama).toHaveBeenCalledWith({
      modelId: 'qwen3:8b', modelIds: ['qwen3:8b', 'llama3.2:3b'], baseUrl: OLLAMA_DEFAULT_BASE_URL, activate: true,
      models: [{ id: 'qwen3:8b' }, { id: 'llama3.2:3b' }],
    });
  });

  test('rediscovery preserves an installed selection on the same server', async () => {
    const fetch = jest.fn(async () => new Response(JSON.stringify({ models: [
      { name: 'qwen3:8b' }, { name: 'llama3.2:3b' },
    ] })));
    const { resolver, store } = createResolver({
      kind: 'ollama', providerId: 'ollama', modelId: 'llama3.2:3b', baseUrl: OLLAMA_DEFAULT_BASE_URL,
    }, { fetch });
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'llama3.2:3b' }));
    await resolver.refreshModels({ providerId: 'ollama' });
    expect(store.saveOllama).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: 'llama3.2:3b', activate: false }));
  });

  test('retains a checked capability on refresh only for the identical model digest and server', async () => {
    const digest = 'a'.repeat(64);
    const connection = { kind: 'ollama', providerId: 'ollama', modelId: 'local', modelIds: ['local'],
      baseUrl: OLLAMA_DEFAULT_BASE_URL, models: [{ id: 'local', tools: true, digest }] };
    let currentDigest = digest;
    const fetch = jest.fn(async url => new Response(JSON.stringify(url.endsWith('/api/tags')
      ? { models: [{ name: 'local', digest: currentDigest }] } : {})));
    const { resolver, store } = createResolver(connection, { fetch });
    store.getPublicStatus.mockReturnValue({ configured: true, connections: [connection] });
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenLastCalledWith(expect.objectContaining({ models: [{ id: 'local', tools: true, digest }] }));
    currentDigest = 'b'.repeat(64);
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenLastCalledWith(expect.objectContaining({ models: [{ id: 'local', digest: currentDigest }] }));
    currentDigest = undefined;
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenLastCalledWith(expect.objectContaining({ models: [{ id: 'local' }] }));
  });

  test('prefers a tool-capable installed model and keeps incompatible models for management', async () => {
    const fetch = jest.fn(async (url, options) => new Response(JSON.stringify(url.endsWith('/api/tags')
      ? { models: [{ name: 'gemma3:4b' }, { name: 'unreported' }, { name: 'qwen3:8b' }] }
      : { capabilities: JSON.parse(options.body).model === 'qwen3:8b' ? ['tools', 'completion'] :
        JSON.parse(options.body).model === 'gemma3:4b' ? ['completion', 'vision'] : undefined })));
    const { resolver, store } = createResolver(null, { fetch });
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'qwen3:8b', activate: true,
      models: [{ id: 'gemma3:4b', tools: false }, { id: 'unreported' }, { id: 'qwen3:8b', tools: true }],
    }));
    expect(fetch.mock.calls.every(([url]) => !url.includes('completions'))).toBe(true);
  });

  test('connects an incompatible library for management without making it active', async () => {
    const fetch = jest.fn(async url => new Response(JSON.stringify(url.endsWith('/api/tags')
      ? { models: [{ name: 'local' }] } : { capabilities: ['completion'] })));
    const { resolver, store } = createResolver(null, { fetch });
    await resolver.configureOllama();
    expect(store.saveOllama).toHaveBeenCalledWith(expect.objectContaining({ activate: false, models: [{ id: 'local', tools: false }] }));
  });

  test('rechecks old saved connections before selecting or starting a model, without inference', async () => {
    const fetch = jest.fn(async () => new Response('{"capabilities":["completion","vision"]}'));
    const { resolver, store, runtime } = createResolver({
      kind: 'ollama', providerId: 'ollama', modelId: 'local', baseUrl: OLLAMA_DEFAULT_BASE_URL,
    }, { fetch });
    await expect(resolver.selectModel({ providerId: 'ollama', modelId: 'local' }))
      .rejects.toMatchObject({ code: 'AGENT_OLLAMA_TOOLS_UNSUPPORTED' });
    await expect(resolver.resolveModel()).rejects.toMatchObject({ code: 'AGENT_OLLAMA_TOOLS_UNSUPPORTED' });
    expect(store.select).not.toHaveBeenCalled();
    expect(runtime.registerProvider).not.toHaveBeenCalled();
    expect(store.updateOllamaModel).toHaveBeenCalledWith(OLLAMA_DEFAULT_BASE_URL, 'local', false);
  });

  test('a failed compatibility check does not mark an unknown model incompatible', async () => {
    const { resolver, store } = createResolver({
      kind: 'ollama', providerId: 'ollama', modelId: 'local', baseUrl: OLLAMA_DEFAULT_BASE_URL,
    }, { fetch: jest.fn(async () => new Response('{}', { status: 503 })) });
    await expect(resolver.testConnection({ providerId: 'ollama', modelId: 'local' }))
      .rejects.toMatchObject({ code: 'AGENT_OLLAMA_CHECK_FAILED' });
    expect(store.updateOllamaModel).not.toHaveBeenCalled();
  });

  test('a successful synthetic check updates only that installed model', async () => {
    const fetch = jest.fn(async (_url, options) => {
      const value = JSON.parse(options.body).tools[0].function.parameters.properties.value.enum[0];
      return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: {
        name: 'freedom_compatibility_check', arguments: JSON.stringify({ value }),
      } }] } }] }));
    });
    const { resolver, store } = createResolver({
      kind: 'ollama', providerId: 'ollama', modelId: 'local', baseUrl: OLLAMA_DEFAULT_BASE_URL,
    }, { fetch });
    expect(await resolver.testConnection({ providerId: 'ollama', modelId: 'local' })).toMatchObject({ outcome: 'tools_verified' });
    expect(store.updateOllamaModel).toHaveBeenCalledWith(OLLAMA_DEFAULT_BASE_URL, 'local', true);
    await expect(resolver.testConnection({ providerId: 'ollama', modelId: 'not-installed' }))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_INVALID' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['empty', () => new Response('{"models":[]}'), 'AGENT_OLLAMA_NO_MODELS'],
    ['offline', () => { throw new Error('connection refused'); }, 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['HTTP error', () => new Response('{}', { status: 500 }), 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['malformed JSON', () => new Response('oops'), 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['missing models', () => new Response('{}'), 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['invalid name', () => new Response('{"models":[{"name":"bad\\nname"}]}'), 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['oversized body', () => new Response('x'.repeat(1024 * 1024 + 1)), 'AGENT_OLLAMA_DISCOVERY_FAILED'],
    ['too many models', () => new Response(JSON.stringify({ models: Array.from({ length: 129 }, (_, i) => ({ name: `model-${i}` })) })), 'AGENT_OLLAMA_MODEL_LIMIT'],
  ])('leaves the saved connection intact on %s discovery', async (_name, response, code) => {
    const { resolver, store } = createResolver(null, { fetch: jest.fn(async () => response()) });
    await expect(resolver.configureOllama()).rejects.toMatchObject({ code });
    expect(store.saveOllama).not.toHaveBeenCalled();
  });

  test('rejects a remote Ollama URL before making a discovery request', async () => {
    const fetch = jest.fn();
    const { resolver } = createResolver(null, { fetch });
    await expect(resolver.configureOllama({ baseUrl: 'http://example.com' })).rejects.toMatchObject({ code: 'AGENT_PROVIDER_INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('rejects unsupported privacy settings and validates bounded favorites', () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'openrouter',
      modelId: 'model-c',
      apiKey: 'secret',
    });
    ctx.store.savePreferences = jest.fn();
    expect(() =>
      ctx.resolver.setPreferences({ providerId: 'openrouter', privacyPolicy: 'tee' })
    ).toThrow();
    expect(() =>
      ctx.resolver.setPreferences({ providerId: 'openrouter', favoriteModelIds: ['bad\nmodel'] })
    ).toThrow();
    ctx.resolver.setPreferences({
      providerId: 'openrouter',
      privacyPolicy: 'zdr',
      favoriteModelIds: ['one', 'one', 'two'],
    });
    expect(ctx.store.savePreferences).toHaveBeenCalledWith('openrouter', {
      privacyPolicy: 'zdr',
      favoriteModelIds: ['one', 'two'],
    });
  });

  test('private selection blocks unsupported, reclassified and expired catalog entries', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'venice',
      modelId: 'private-model',
      apiKey: 'secret',
    });
    const model = {
      id: 'private-model',
      name: 'Private',
      tools: true,
      available: true,
      privacy: 'private',
      contextWindow: 32000,
      maxTokens: 4096,
    };
    const entry = { updatedAt: Date.now(), models: [model] };
    ctx.resolver.catalog = { get: (id) => (id === 'venice' ? entry : { models: [] }) };
    ctx.store.getPublicStatus.mockReturnValue({
      connections: [{ providerId: 'venice', privacyPolicy: 'private' }],
    });
    await expect(ctx.resolver.resolveModel()).resolves.toMatchObject({
      model: { id: 'private-model' },
    });
    model.privacy = 'anonymized';
    await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({ code: 'AGENT_MODEL_POLICY' });
    model.privacy = 'private';
    entry.updatedAt = Date.now() - 86_400_001;
    await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({
      code: 'AGENT_CATALOG_EXPIRED',
    });
    expect(ctx.store.select).not.toHaveBeenCalled();
  });

  test('a refresh uses only the selected provider credential and never saves an entered key', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'venice',
      modelId: 'test',
      apiKey: 'saved',
    });
    ctx.resolver.catalog.refresh = jest.fn();
    await ctx.resolver.refreshModels({ providerId: 'venice' });
    expect(ctx.store.getSelection).toHaveBeenCalledWith('venice');
    expect(ctx.resolver.catalog.refresh).toHaveBeenCalledWith('venice', 'saved', expect.any(Object));
    await ctx.resolver.refreshModels({ providerId: 'venice', apiKey: 'entered' });
    expect(ctx.resolver.catalog.refresh).toHaveBeenLastCalledWith('venice', 'entered', expect.any(Object));
    expect(ctx.store.saveHosted).not.toHaveBeenCalled();
  });

  test('connection test sends only a fixed, bounded prompt and exposes no provider output', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'openai',
      modelId: 'model-b',
      apiKey: 'secret',
    });
    ctx.runtime.completeSimple = jest
      .fn()
      .mockResolvedValue({
        stopReason: 'stop',
        content: [{ type: 'text', text: 'sensitive diagnostic' }],
      });
    const result = await ctx.resolver.testConnection({
      providerId: 'openai',
      modelId: 'model-b',
      prompt: 'private user content',
    });
    expect(result).toEqual({ elapsedMs: expect.any(Number) });
    ctx.runtime.completeSimple.mockResolvedValue({ stopReason: 'length', content: [] });
    await expect(ctx.resolver.testConnection({ providerId: 'openai', modelId: 'model-b' })).resolves.toMatchObject({ outcome: 'token_limit' });
    expect(ctx.runtime.completeSimple).toHaveBeenCalledWith(
      expect.any(Object),
      {
        messages: [{ role: 'user', content: 'Reply with OK.', timestamp: expect.any(Number) }],
      },
      expect.objectContaining({ maxTokens: 32, maxRetries: 0, signal: expect.any(AbortSignal) })
    );
    ctx.runtime.completeSimple.mockResolvedValue({
      stopReason: 'error',
      errorMessage: 'raw credential',
    });
    await expect(
      ctx.resolver.testConnection({ providerId: 'openai', modelId: 'model-b' })
    ).rejects.toMatchObject({ code: 'AGENT_PROVIDER_TEST_FAILED' });
  });

  test('configures and resolves a hosted model with only an in-memory key', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'anthropic',
      modelId: 'model-a',
      apiKey: 'sk-secret',
    });

    await ctx.resolver.configureHosted({
      providerId: 'anthropic',
      modelId: 'model-a',
      apiKey: 'sk-new',
    });
    const resolved = await ctx.resolver.resolveModel();

    expect(ctx.store.saveHosted).toHaveBeenCalledWith({
      providerId: 'anthropic',
      modelId: 'model-a',
      apiKey: 'sk-new',
    });
    expect(ctx.runtime.setRuntimeApiKey).toHaveBeenCalledWith('anthropic', 'sk-secret');
    expect(resolved.model).toMatchObject({ provider: 'anthropic', id: 'model-a' });
    expect(resolved.thinkingLevel).toBe('off');
  });

  test('rejects retired Free Pi configuration and runtime selection before supplying a key', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'freepi',
      modelId: 'retired-model',
      apiKey: 'test-key',
    });
    await expect(
      ctx.resolver.configureHosted({
        providerId: 'freepi',
        modelId: 'retired-model',
        apiKey: 'test-key',
      })
    ).rejects.toMatchObject({ code: 'AGENT_PROVIDER_INVALID' });
    await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({
      code: 'AGENT_PROVIDER_INVALID',
    });
    expect(ctx.store.saveHosted).not.toHaveBeenCalled();
    expect(ctx.runtime.registerProvider).not.toHaveBeenCalled();
    expect(ctx.runtime.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(ctx.resolver.loadSdk).not.toHaveBeenCalled();
  });

  test('rejects unsupported providers, unknown models, and malformed keys', async () => {
    const ctx = createResolver();
    await expect(
      ctx.resolver.configureHosted({ providerId: 'google', modelId: 'x', apiKey: 'key' })
    ).rejects.toThrow('not supported');
    await expect(
      ctx.resolver.configureHosted({ providerId: 'openai', modelId: 'missing', apiKey: 'key' })
    ).rejects.toThrow('not available');
    await expect(
      ctx.resolver.configureHosted({ providerId: 'openai', modelId: 'model-b', apiKey: ' key ' })
    ).rejects.toThrow('API key is invalid');
  });

  test('registers an explicitly loopback Ollama model', async () => {
    const ctx = createResolver({
      kind: 'ollama',
      providerId: 'ollama',
      modelId: 'qwen2.5:7b',
      baseUrl: OLLAMA_DEFAULT_BASE_URL,
    });

    const resolved = await ctx.resolver.resolveModel();

    expect(ctx.runtime.registerProvider).toHaveBeenCalledWith(
      'ollama',
      expect.objectContaining({
        baseUrl: OLLAMA_DEFAULT_BASE_URL,
        api: 'openai-completions',
        models: [expect.objectContaining({ id: 'qwen2.5:7b' })],
      })
    );
    expect(ctx.runtime.setRuntimeApiKey).toHaveBeenCalledWith('ollama', 'ollama');
    expect(resolved.model).toMatchObject({ provider: 'ollama', id: 'qwen2.5:7b' });
  });

  test('records an explicit streamed tool rejection without consuming or replacing the stream', async () => {
    const selection = { kind: 'ollama', providerId: 'ollama', modelId: 'local', baseUrl: OLLAMA_DEFAULT_BASE_URL };
    const ctx = createResolver(selection);
    const final = { stopReason: 'error', errorMessage: '400: local does not support tools' };
    const stream = { result: jest.fn(async () => final) };
    ctx.runtime.streamSimple = jest.fn(() => stream);
    const resolved = await ctx.resolver.resolveModel();
    expect(resolved.modelRuntime.streamSimple(resolved.model, {})).toBe(stream);
    await stream.result();
    expect(ctx.store.updateOllamaModel).toHaveBeenCalledWith(OLLAMA_DEFAULT_BASE_URL, 'local', false);
  });

  test('does not mark a changed Ollama destination from an old runtime failure', async () => {
    const selection = { kind: 'ollama', providerId: 'ollama', modelId: 'local', baseUrl: OLLAMA_DEFAULT_BASE_URL };
    const ctx = createResolver(selection);
    let finish;
    ctx.runtime.completeSimple = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    const resolved = await ctx.resolver.resolveModel();
    const pending = resolved.modelRuntime.completeSimple(resolved.model, {});
    ctx.store.getSelection.mockReturnValue({ ...selection, baseUrl: 'http://localhost:11435/v1' });
    finish({ stopReason: 'error', errorMessage: '400: local does not support tools' });
    await pending;
    expect(ctx.store.updateOllamaModel).not.toHaveBeenCalled();
  });

  test('logs in and resolves ChatGPT subscription models through Pi OAuth', async () => {
    const ctx = createResolver({
      kind: 'subscription',
      providerId: 'openai-codex',
      modelId: 'codex-model',
    });
    const interaction = {
      signal: new AbortController().signal,
      prompt: jest.fn(),
      notify: jest.fn(),
    };

    await ctx.resolver.loginSubscription(
      { providerId: 'openai-codex', modelId: 'codex-model' },
      interaction
    );
    const resolved = await ctx.resolver.resolveModel();

    expect(ctx.runtime.login).toHaveBeenCalledWith('openai-codex', 'oauth', interaction, undefined);
    expect(ctx.store.saveSubscription).toHaveBeenCalledWith({
      providerId: 'openai-codex',
      modelId: 'codex-model',
    });
    expect(ctx.runtime.refresh).toHaveBeenCalledWith({
      allowNetwork: false,
    });
    expect(resolved.model).toMatchObject({ provider: 'openai-codex', id: 'codex-model' });
    expect(resolved.thinkingLevel).toBe('medium');
    expect(ctx.runtime.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(ctx.runtime.registerProvider).toHaveBeenCalledWith(
      'openai-codex',
      expect.objectContaining({ api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' })
    );
  });

  test('selects only models exposed by a configured provider connection', async () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'openai',
      modelId: 'model-b',
      apiKey: 'sk-secret',
    });

    await expect(
      ctx.resolver.selectModel({ providerId: 'openai', modelId: 'model-b' })
    ).resolves.toMatchObject({ configured: true });
    expect(ctx.store.select).toHaveBeenCalledWith('openai', 'model-b');
    await expect(
      ctx.resolver.selectModel({ providerId: 'openai', modelId: 'missing' })
    ).rejects.toMatchObject({ code: 'AGENT_MODEL_INVALID' });
    await expect(
      ctx.resolver.selectModel({ providerId: 'anthropic', modelId: 'model-a' })
    ).rejects.toMatchObject({ code: 'AGENT_MODEL_INVALID' });
  });

  test('removes a provider connection without clearing the full store', () => {
    const ctx = createResolver({
      kind: 'hosted',
      providerId: 'openai',
      modelId: 'model-b',
      apiKey: 'sk-secret',
    });

    ctx.resolver.removeProvider({ providerId: 'openai' });

    expect(ctx.store.remove).toHaveBeenCalledWith('openai');
    expect(ctx.store.clear).not.toHaveBeenCalled();
  });

  test('refuses subscription login before OAuth when secure storage is unavailable', async () => {
    const ctx = createResolver();
    ctx.store.isEncryptionAvailable.mockReturnValue(false);

    await expect(
      ctx.resolver.loginSubscription(
        { providerId: 'openai-codex', modelId: 'codex-model' },
        { prompt: jest.fn(), notify: jest.fn() }
      )
    ).rejects.toMatchObject({ code: 'AGENT_SECURE_STORAGE_UNAVAILABLE' });
    expect(ctx.runtime.login).not.toHaveBeenCalled();
  });

  test('fails closed when Pi does not accept the stored subscription credential', async () => {
    const ctx = createResolver({
      kind: 'subscription',
      providerId: 'openai-codex',
      modelId: 'codex-model',
    });
    ctx.runtime.hasConfiguredAuth.mockReturnValue(false);

    await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({
      code: 'AGENT_PROVIDER_AUTH_UNAVAILABLE',
    });
    expect(ctx.runtime.refresh).toHaveBeenCalledWith({
      allowNetwork: false,
    });
  });

  test.each([
    'https://127.0.0.1:11434/v1',
    'http://192.168.1.5:11434/v1',
    'http://user:pass@localhost:11434/v1',
    'http://localhost:11434/v1?token=secret',
  ])('rejects non-loopback or credential-bearing Ollama URL %s', (url) => {
    expect(() => normalizeOllamaBaseUrl(url)).toThrow('loopback HTTP URL');
  });

  test('normalizes supported Ollama URLs to the OpenAI-compatible v1 endpoint', () => {
    expect(normalizeOllamaBaseUrl('http://localhost:11434')).toBe('http://localhost:11434/v1');
    expect(normalizeOllamaBaseUrl('http://[::1]:11434/v1/')).toBe('http://[::1]:11434/v1');
  });

  test('returns a renderer-safe hosted catalog without credentials', async () => {
    const ctx = createResolver();
    const catalog = await ctx.resolver.getCatalog();
    expect(catalog.map((provider) => provider.providerId)).toEqual([
      'openai',
      'anthropic',
      'xai',
      'meta',
      'openrouter',
      'venice',
      'near-ai',
      'anthropic-claude',
      'openai-chatgpt',
      'meta-subscription',
      'openai-codex',
    ]);
    expect(catalog.find((p) => p.providerId === 'anthropic').models).toEqual([
      expect.objectContaining({ id: 'model-a', name: 'Model A', reasoning: false }),
    ]);
    expect(catalog.find((p) => p.providerId === 'meta').models).toEqual([
      expect.objectContaining({ id: 'muse-spark-1.3', name: 'Muse Spark 1.3' }),
    ]);
    expect(catalog.find((p) => p.providerId === 'venice')).toMatchObject({ canRefresh: true });
    expect(JSON.stringify(await ctx.resolver.getCatalog())).not.toContain('sk-secret');
  });

  test('fails when no model is configured', async () => {
    const ctx = createResolver();
    await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({
      code: 'AGENT_MODEL_UNAVAILABLE',
    });
  });
});

test('refreshes cached Venice encryption metadata before resolving a model, including a failed refresh', async () => {
  const ctx = createResolver({ kind: 'hosted', providerId: 'venice', modelId: 'qwen', apiKey: 'secret' });
  const model = { id: 'qwen', name: 'Qwen', available: true, tools: true, attestation: true,
    privacy: 'private', contextWindow: 32000, maxTokens: 4096 };
  const entry = { updatedAt: Date.now(), models: [model] };
  const refresh = jest.fn(async () => { model.e2ee = true; });
  ctx.resolver.catalog = { get: id => id === 'venice' ? entry : { models: [] }, refresh };
  const resolved = await ctx.resolver.resolveModel();
  expect(refresh).toHaveBeenCalledWith('venice', 'secret');
  expect(resolved.modelRuntime.privacyDescriptor(resolved.model)).toMatchObject({ e2ee: true, attestation: true });
  await ctx.resolver.resolveModel();
  expect(refresh).toHaveBeenCalledTimes(1);
  delete model.e2ee;
  refresh.mockRejectedValue(new Error('offline'));
  await expect(ctx.resolver.resolveModel()).rejects.toMatchObject({ code: 'AGENT_CATALOG_UNAVAILABLE' });
});


test('Claude subscription uses the installed login without reading or creating OAuth credentials', async () => {
  const checkClaudeLogin = jest.fn(async () => '/native/claude');
  const { resolver, store, runtime } = createResolver(null, { checkClaudeLogin });
  const signal = new AbortController().signal;
  await resolver.loginSubscription({ providerId: 'anthropic-claude', modelId: 'sonnet' }, { signal });
  expect(checkClaudeLogin).toHaveBeenCalledWith({ signal });
  expect(store.saveSubscription).toHaveBeenCalledWith({ providerId: 'anthropic-claude', modelId: 'sonnet' });
  expect(runtime.login).not.toHaveBeenCalled();
  expect(runtime.setRuntimeApiKey).not.toHaveBeenCalled();
  await expect(resolver.loginSubscription({ providerId: 'anthropic-claude', modelId: 'unknown' }, { signal })).rejects.toMatchObject({ code: 'AGENT_MODEL_INVALID' });
});

test('listing providers never starts an unconnected Claude installation', async () => {
  const discoverClaudeModels = jest.fn();
  const { resolver } = createResolver(null, { discoverClaudeModels });
  const catalog = await resolver.getCatalog();
  expect(catalog.find(provider => provider.providerId === 'anthropic-claude').models).toHaveLength(3);
  expect(discoverClaudeModels).not.toHaveBeenCalled();
});

test.each(['AGENT_CLAUDE_CONFIGURATION', 'AGENT_CLAUDE_BRIDGE_TIMEOUT', 'AGENT_CLAUDE_VERSION'])(
  'Claude discovery failures (%s) prevent connecting without breaking unrelated provider lists', async code => {
  const conflict = Object.assign(new Error('Fixture tool conflict'), { code });
  const { resolver, store } = createResolver(null, {
    checkClaudeLogin: jest.fn(async () => '/native/claude'),
    discoverClaudeModels: jest.fn(async () => { throw conflict; }),
  });
  await expect(resolver.loginSubscription({ providerId: 'anthropic-claude', modelId: 'sonnet' })).rejects.toBe(conflict);
  expect(store.saveSubscription).not.toHaveBeenCalled();
  await expect(resolver.getCatalog()).resolves.toEqual(expect.any(Array));
  });

test('existing Claude connections require reviewing the disclosure before any CLI discovery or run', async () => {
  const discoverClaudeModels = jest.fn();
  const checkClaudeLogin = jest.fn();
  const { resolver } = createResolver({ kind: 'subscription', providerId: 'anthropic-claude', modelId: 'sonnet' },
    { discoverClaudeModels, checkClaudeLogin });
  await resolver.getCatalog();
  await resolver.refreshModels({ providerId: 'anthropic-claude' });
  await expect(resolver.resolveModel()).rejects.toMatchObject({ code: 'AGENT_CLAUDE_RECONNECT_REQUIRED' });
  await expect(resolver.selectModel({ providerId: 'anthropic-claude', modelId: 'sonnet' })).rejects.toMatchObject({ code: 'AGENT_CLAUDE_RECONNECT_REQUIRED' });
  expect(discoverClaudeModels).not.toHaveBeenCalled();
  expect(checkClaudeLogin).not.toHaveBeenCalled();
});

test('Claude configuration failures are cached briefly and retried on explicit refresh', async () => {
  const conflict = Object.assign(new Error('Fixture conflict'), { code: 'AGENT_CLAUDE_CONFIGURATION' });
  const discoverClaudeModels = jest.fn(async () => { throw conflict; });
  const { resolver } = createResolver({ kind: 'subscription', providerId: 'anthropic-claude', modelId: 'opus', organizationPolicyAcknowledged: true }, { discoverClaudeModels });
  await resolver.getCatalog();
  await resolver.getCatalog();
  await expect(resolver.resolveModel()).rejects.toBe(conflict);
  expect(discoverClaudeModels).toHaveBeenCalledTimes(1);
  await resolver.refreshModels({ providerId: 'anthropic-claude' });
  expect(discoverClaudeModels).toHaveBeenCalledTimes(2);
});

test('a Claude bridge timeout is not cached, so retrying runs discovery again', async () => {
  const timeout = Object.assign(new Error('Fixture slow bridge'), { code: 'AGENT_CLAUDE_BRIDGE_TIMEOUT' });
  const discoverClaudeModels = jest.fn(async () => { throw timeout; });
  const { resolver } = createResolver({ kind: 'subscription', providerId: 'anthropic-claude', modelId: 'opus', organizationPolicyAcknowledged: true },
    { discoverClaudeModels, checkClaudeLogin: jest.fn(async () => '/native/claude') });
  const [first, second] = await Promise.allSettled([resolver.getClaudeModels(), resolver.getClaudeModels()]);
  expect(first.reason).toBe(timeout);
  expect(second.reason).toBe(timeout);
  expect(discoverClaudeModels).toHaveBeenCalledTimes(1);
  await expect(resolver.resolveModel()).rejects.toBe(timeout);
  expect(discoverClaudeModels).toHaveBeenCalledTimes(2);
  discoverClaudeModels.mockImplementationOnce(async () => require('./claude-cli').normalizeClaudeModels([{ value: 'opus', displayName: 'Opus 5.5' }]));
  await expect(resolver.getClaudeModels()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'opus' })]));
  expect(discoverClaudeModels).toHaveBeenCalledTimes(3);
});

test('Claude runtime never falls back to a Pi API transport', async () => {
  const checkClaudeLogin = jest.fn(async () => '/native/claude');
  const { resolver, runtime } = createResolver({ kind: 'subscription', providerId: 'anthropic-claude', modelId: 'opus', organizationPolicyAcknowledged: true }, { checkClaudeLogin });
  const resolved = await resolver.resolveModel();
  expect(resolved.model.provider).toBe('anthropic-claude');
  expect(typeof resolved.modelRuntime.createFreedomSession).toBe('function');
  expect(resolved.modelRuntime.streamSimple).toBeUndefined();
  expect(runtime.setRuntimeApiKey).not.toHaveBeenCalled();
  checkClaudeLogin.mockRejectedValueOnce(new Error('CLI unavailable'));
  await expect(resolver.resolveModel()).rejects.toThrow('CLI unavailable');
});

test('Claude catalogue discovery is shared, preserves alias selections, and refreshes version labels', async () => {
  const { normalizeClaudeModels } = require('./claude-cli');
  const discovered = normalizeClaudeModels([
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
    { value: 'claude-sonnet-5', displayName: 'Sonnet 5' },
  ]);
  const discoverClaudeModels = jest.fn(async () => discovered);
  const { resolver, store } = createResolver({ kind: 'subscription', providerId: 'anthropic-claude', modelId: 'opus', organizationPolicyAcknowledged: true },
    { discoverClaudeModels, checkClaudeLogin: jest.fn(async () => '/native/claude') });
  const [first, second] = await Promise.all([resolver.getCatalog(), resolver.getCatalog()]);
  expect(discoverClaudeModels).toHaveBeenCalledTimes(1);
  const catalog = first.find(p => p.providerId === 'anthropic-claude');
  expect(catalog).toEqual(second.find(p => p.providerId === 'anthropic-claude'));
  expect(catalog.canRefresh).toBe(true);
  expect(catalog.models.map(m => m.name)).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5']);
  await resolver.selectModel({ providerId: 'anthropic-claude', modelId: 'claude-sonnet-5' });
  expect(store.select).toHaveBeenCalledWith('anthropic-claude', 'claude-sonnet-5');
  expect((await resolver.resolveModel()).model.name).toBe('Claude Opus 5.5');
  await resolver.refreshModels({ providerId: 'anthropic-claude' });
  expect(discoverClaudeModels).toHaveBeenCalledTimes(2);
  discoverClaudeModels.mockRejectedValueOnce(new Error('CLI unavailable'));
  const fallback = (await resolver.refreshModels({ providerId: 'anthropic-claude' })).find(p => p.providerId === 'anthropic-claude');
  expect(fallback.models.map(m => m.name)).toEqual(['Claude Sonnet · CLI default', 'Claude Opus · CLI default', 'Claude Haiku · CLI default']);
  expect(fallback.models.some(m => m.name.includes('5.5'))).toBe(false);
});

test('a disabled-generation discovery cannot save a connection after AI is re-enabled', async () => {
  let finish;
  const controller = new AbortController();
  const { resolver, store } = createResolver(null, {
    featureSignal: () => controller.signal,
    fetch: () => new Promise(resolve => { finish = resolve; }),
  });
  const pending = resolver.configureOllama();
  controller.abort();
  finish(new Response(JSON.stringify({ models: [{ name: 'fixture' }] })));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(store.saveOllama).not.toHaveBeenCalled();
});

test('Freedom sessions send Anthropic every request without a server-held message thread', () => {
  const { execFileSync } = require('node:child_process');
  const script = String.raw`
(async () => {
  const assert = require('node:assert/strict');
  const { loadPiSdk } = require('./src/main/agent/pi-sdk');
  const { AgentProviderResolver } = require('./src/main/agent/provider-resolver');
  const { createIsolatedPiSession } = require('./src/main/agent/pi-session-factory');
  const sdk = await loadPiSdk();
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    const events = [
      ['message_start', { type: 'message_start', message: { id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: 'fixture',
        content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ready' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    return new Response(events.map(([event, data]) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const runtimeFor = async bound => {
    const runtime = await sdk.ModelRuntime.create({ credentials: { read: async () => undefined, list: async () => [] },
      modelsPath: null, modelsStorePath: null, refreshOnCreate: false, allowModelNetwork: false });
    await runtime.setRuntimeApiKey('anthropic', 'fixture-not-a-credential');
    const selection = { kind: 'hosted', providerId: 'anthropic', apiKey: 'fixture-not-a-credential' };
    if (bound) AgentProviderResolver.prototype.bindConnection.call({ credentialBindings: new Map(),
      store: { getSelection: () => selection }, fetch: globalThis.fetch }, runtime, selection);
    return runtime;
  };
  const converse = async bound => {
    requests.length = 0;
    const runtime = await runtimeFor(bound);
    const model = runtime.getModel('anthropic', 'claude-haiku-4-5');
    assert.equal(model.baseUrl, 'https://api.anthropic.com');
    const { session } = await createIsolatedPiSession({ sdk, model, modelRuntime: runtime, customTools: [] });
    await session.prompt('First');
    await session.prompt('Second');
    session.dispose();
    assert.equal(requests.length, 2);
    return requests.map(request => ({ thread: request.body.thread, beta: request.headers.get('anthropic-beta') || '',
      messages: request.body.messages.length }));
  };

  // Pi 1.10 on its own asks Anthropic to hold every request in a thread.
  // (Freedom's request-only clock changes the prefix, so each one is a new thread.)
  const upstream = await converse(false);
  for (const request of upstream) {
    assert.equal(request.thread.type, 'create');
    assert.match(request.beta, /message-threads/);
  }

  // Through Freedom's runtime, both requests are self-contained, as with Pi 1.5.
  const freedom = await converse(true);
  for (const request of freedom) {
    assert.equal(request.thread, undefined);
    assert.doesNotMatch(request.beta, /message-threads/);
  }
  assert(freedom[1].messages > freedom[0].messages);
  process.stdout.write('passed');
})().catch(error => { console.error(error); process.exit(1); });
`;
  expect(execFileSync(process.execPath, ['-e', script], {
    cwd: require('node:path').resolve(__dirname, '../../..'), encoding: 'utf8', timeout: 20000,
  })).toBe('passed');
}, 25000);

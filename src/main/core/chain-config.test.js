const { EventEmitter } = require('events');
const {
  ChainConfig,
  ChainReferences,
  buildChainSnapshot,
  wireQuorum,
  isUserConfiguredRpc,
  rpcPairs,
  MAX_RPC_ENDPOINTS,
  CONTROL_WATCHDOG_MS,
} = require('./chain-config');

// The Safe E2E's provider-identity seam with its real gate, under the
// launch facts a test sets (packaged and no variable unless it says).
let mockE2eLaunch = { isPackaged: true, env: {} };
jest.mock('../networks/e2e-provider-identities', () => {
  const actual = jest.requireActual('../networks/e2e-provider-identities');
  return {
    ...actual,
    activeProviderIdentityOverrides: () =>
      actual.providerIdentityOverrides({ ...mockE2eLaunch, fromAsar: false }),
  };
});
// Built at run time, so the text is the character itself.
const LONE = String.fromCharCode(0xd800);
const REPLACEMENT = String.fromCharCode(0xfffd);

/** A registry with Ethereum, Gnosis and Base as chains.json has them, a
 * user's endpoint on Gnosis, and a custom chain without orders. */
function registry(overrides = {}) {
  const networks = {
    1: {
      name: 'Ethereum',
      access: {
        readOrder: ['myotis', 'colibri', 'quorum', 'direct'],
        broadcastOrder: ['myotis', 'direct'],
      },
      quorum: { k: 3, m: 2, timeoutMs: 5000, anchor: 'latest', anchorTtlMs: 30000 },
    },
    100: { name: 'Gnosis Chain', zkProof: false, access: {}, quorum: { k: '4' } },
    8453: { name: 'Base', access: { readOrder: ['quorum', 'direct'], broadcastOrder: ['direct'] } },
    777: { name: 'Odd Chain', access: {}, quorum: {} },
  };
  const endpoints = {
    1: {
      rpc: ['https://a.eth.example', 'https://b.eth.example'],
      prover: ['https://p1.example', 'https://p2.example'],
    },
    100: { rpc: ['https://user.gno.example', 'https://a.eth.example'], prover: [] },
    8453: { rpc: ['https://base.example'], prover: [] },
    777: { rpc: [], prover: [] },
  };
  return {
    getAllNetworks: () => networks,
    getEndpoints: (chainId, role) => endpoints[String(chainId)]?.[role] ?? [],
    getEndpointSources: (chainId) =>
      String(chainId) === '100'
        ? [{ id: 'mine', keyed: false, coverage: { 100: 'https://user.gno.example' } }]
        : [],
    getEndpointSourceList: () => [{ id: 'mine', builtin: false, removed: false, keyed: false }],
    ...overrides,
  };
}

const myotis = (ready = { 1: true, 100: false }) => ({
  NETWORKS: new Map([
    [1, { chainId: 1, displayName: 'Ethereum' }],
    [100, { chainId: 100, displayName: 'Gnosis' }],
  ]),
  isReady: jest.fn((chainId) => ready[chainId] === true),
});

const sources = (overrides = {}) => ({
  registry: registry(),
  myotis: myotis(),
  ...overrides,
});

describe('ChainReferences', () => {
  test('each (chain, URL) has its own reference, which maps back to both', () => {
    const refs = new ChainReferences(Buffer.alloc(32, 1));
    const eth = refs.endpointRef(1, 'https://a.example');
    const gno = refs.endpointRef(100, 'https://a.example');
    expect(eth).toMatch(/^c[0-9a-f]{32}$/);
    expect(gno).not.toBe(eth);
    expect(refs.endpointRef(1, 'https://a.example')).toBe(eth);
    expect(refs.endpoint(eth)).toEqual({ url: 'https://a.example', chainId: 1 });
    expect(refs.endpoint(gno)).toEqual({ url: 'https://a.example', chainId: 100 });
    // Another process's key: other references.
    expect(new ChainReferences(Buffer.alloc(32, 2)).endpointRef(1, 'https://a.example')).not.toBe(
      eth
    );
    expect(refs.endpoint('c00')).toBeNull();
    expect(refs.endpoint(undefined)).toBeNull();
  });
});

describe('the snapshot', () => {
  test('every configured chain, as the router reads it, by reference', () => {
    const refs = new ChainReferences();
    const snapshot = buildChainSnapshot(refs, sources());
    const ref = (chainId, url) => refs.endpointRef(chainId, url);
    expect(snapshot).toEqual({
      chains: [
        {
          chain_id: 1,
          display_name: 'Ethereum',
          read_order: ['myotis', 'colibri', 'quorum', 'direct'],
          broadcast_order: ['myotis', 'direct'],
          // Raw, and only what the router reads.
          quorum: { k: 3, m: 2, timeout_ms: 5000 },
          rpc: [
            { endpoint: ref(1, 'https://a.eth.example'), user_configured: false, provider: 0 },
            { endpoint: ref(1, 'https://b.eth.example'), user_configured: false, provider: 1 },
          ],
          // The first prover.
          prover: { endpoint: ref(1, 'https://p1.example'), zk: true },
          myotis: true,
        },
        {
          chain_id: 100,
          // Myotis' own name for the chain, which its errors use.
          display_name: 'Gnosis',
          // No orders configured: the router's defaults for a Myotis chain.
          read_order: ['myotis', 'colibri', 'quorum', 'direct'],
          broadcast_order: ['myotis', 'direct'],
          quorum: { k: '4' },
          rpc: [
            { endpoint: ref(100, 'https://user.gno.example'), user_configured: true, provider: 0 },
            { endpoint: ref(100, 'https://a.eth.example'), user_configured: false, provider: 1 },
          ],
          prover: null,
          myotis: true,
          // The Ant profile's log index.
        },
        {
          chain_id: 777,
          display_name: 'Odd Chain',
          read_order: ['colibri', 'quorum', 'direct'],
          broadcast_order: ['direct'],
          quorum: {},
          rpc: [],
          prover: null,
          myotis: false,
        },
        {
          chain_id: 8453,
          display_name: 'Base',
          read_order: ['quorum', 'direct'],
          broadcast_order: ['direct'],
          rpc: [
            { endpoint: ref(8453, 'https://base.example'), user_configured: false, provider: 0 },
          ],
          prover: null,
          myotis: false,
        },
      ],
    });
    // The same URL on two chains: two references.
    expect(snapshot.chains[0].rpc[0].endpoint).not.toBe(snapshot.chains[1].rpc[1].endpoint);
    expect(JSON.stringify(snapshot)).not.toContain('example');
  });

  test('at most 64 RPC endpoints; names only in orders; chains the wire cannot name left out', () => {
    const many = Array.from({ length: MAX_RPC_ENDPOINTS + 3 }, (_, i) => `https://n${i}.example`);
    const snapshot = buildChainSnapshot(
      new ChainReferences(),
      sources({
        registry: registry({
          getAllNetworks: () => ({
            '01': { name: 'Leading zero' },
            abc: { name: 'Not a number' },
            '-1': { name: 'Negative' },
            5: {
              access: { readOrder: ['quorum', 7, null, 'direct', 'quorum'], broadcastOrder: [] },
            },
            // A custom chain's own name, with a lone surrogate the core
            // couldn't read.
            6: { name: `Odd ${LONE}`, access: { readOrder: [`x${LONE}`] } },
          }),
          getEndpoints: (_chainId, role) => (role === 'rpc' ? [...many, 42] : [null]),
        }),
      })
    );
    expect(snapshot.chains.map((c) => c.chain_id)).toEqual([5, 6]);
    const [chain, odd] = snapshot.chains;
    expect(odd.display_name).toBe(`Odd ${REPLACEMENT}`);
    expect(odd.read_order).toEqual([`x${REPLACEMENT}`]);
    expect(chain.rpc).toHaveLength(MAX_RPC_ENDPOINTS);
    // Repeats and unknown names are the core's to drop (deviation
    // `order-validation`); an empty order stays empty, as the router's.
    expect(chain.read_order).toEqual(['quorum', 'direct', 'quorum']);
    expect(chain.broadcast_order).toEqual([]);
    expect(chain.prover).toBeNull();
    expect(chain.display_name).toBe('5');
    expect(chain).not.toHaveProperty('quorum');
  });

  describe('each URL, with its provider (#1094, #1097)', () => {
    // One Gnosis chain whose RPC list is `urls`, with `mine` a user source.
    const gnosis = (urls) =>
      registry({
        getAllNetworks: () => ({ 100: { name: 'Gnosis Chain', access: {} } }),
        getEndpoints: (_chainId, role) => (role === 'rpc' ? urls : []),
        getEndpointSources: () => [
          { id: 'mine', keyed: false, coverage: { 100: 'https://mine.example/rpc' } },
        ],
      });
    const snapshotRpc = (urls, options) => {
      const refs = new ChainReferences();
      const [chain] = buildChainSnapshot(refs, sources({ registry: gnosis(urls) }), options).chains;
      return { rpc: chain.rpc, ref: (url) => refs.endpointRef(100, url) };
    };
    const entry = (ref, url, provider, userConfigured = false) => ({
      endpoint: ref(url),
      user_configured: userConfigured,
      provider,
    });

    // The core's quorum counts each provider once, at its first URL; Direct
    // keeps every URL, so it fails over to a second at one provider.
    test('every URL goes, numbered by the provider it reaches, the first provider 0', () => {
      const urls = [
        'https://mine.example/rpc',
        'https://a.example',
        'https://a.example/',
        'https://mine.example/other-key',
        'http://127.0.0.1:8545',
        'http://localhost:8545/',
        'http://[::1]:8545',
        'https://lb.drpc.live/gnosis/key',
        'https://gnosis.drpc.org',
        'https://gnosis-mainnet.g.alchemy.com/v2/one',
        'https://gnosis-mainnet.g.alchemy.com/v2/two',
        'http://127.0.0.1:8546',
        'https://b.example',
      ];
      const { rpc, ref } = snapshotRpc(urls);
      expect(rpc).toEqual([
        // The user's provider is counted at the user's URL, with its trust.
        entry(ref, 'https://mine.example/rpc', 0, true),
        entry(ref, 'https://a.example', 1),
        entry(ref, 'https://a.example/', 1),
        entry(ref, 'https://mine.example/other-key', 0),
        // Every loopback endpoint is one provider, whatever its port or address.
        entry(ref, 'http://127.0.0.1:8545', 2),
        entry(ref, 'http://localhost:8545/', 2),
        entry(ref, 'http://[::1]:8545', 2),
        entry(ref, 'https://lb.drpc.live/gnosis/key', 3),
        entry(ref, 'https://gnosis.drpc.org', 3),
        entry(ref, 'https://gnosis-mainnet.g.alchemy.com/v2/one', 4),
        entry(ref, 'https://gnosis-mainnet.g.alchemy.com/v2/two', 4),
        entry(ref, 'http://127.0.0.1:8546', 2),
        entry(ref, 'https://b.example', 5),
      ]);
      // Each URL its own reference: the core learns only which share one.
      expect(new Set(rpc.map((e) => e.endpoint)).size).toBe(urls.length);
    });

    // The Safe E2E lists its anvil fork and a forwarder in front of it, two
    // loopback URLs, and names them as two providers through a test-only
    // seam (networks/e2e-provider-identities.js), so a Safe can activate on
    // the core's verified quorum. chain-config honors it only for an
    // unpackaged launch with the variable set.
    describe('the Safe E2E seam (test-only)', () => {
      const E2E = ['http://127.0.0.1:18847', 'http://127.0.0.1:18849'];
      const env = {
        FREEDOM_E2E_PROVIDER_IDENTITIES: JSON.stringify({
          [E2E[0]]: 'e2e-anvil',
          [E2E[1]]: 'e2e-anvil-forwarder',
        }),
      };
      afterEach(() => {
        mockE2eLaunch = { isPackaged: true, env: {} };
      });

      test('an unpackaged launch with the variable: two providers', () => {
        mockE2eLaunch = { isPackaged: false, env };
        const { rpc, ref } = snapshotRpc(E2E);
        expect(rpc).toEqual([entry(ref, E2E[0], 0), entry(ref, E2E[1], 1)]);
      });

      test.each([
        ['a packaged build, with the variable', { isPackaged: true, env }],
        ['an unpackaged launch without the variable', { isPackaged: false, env: {} }],
      ])('%s: one provider', (_name, launch) => {
        mockE2eLaunch = launch;
        const { rpc, ref } = snapshotRpc(E2E);
        expect(rpc).toEqual([entry(ref, E2E[0], 0), entry(ref, E2E[1], 0)]);
      });
    });

    test('the 64 are the first URLs, a URL listed again counted once', () => {
      const urls = Array.from({ length: MAX_RPC_ENDPOINTS + 3 }, (_, i) => [
        `https://n${i}.example`,
        `https://n${i}.example`,
      ]).flat();
      const { rpc, ref } = snapshotRpc(urls);
      expect(rpc).toHaveLength(MAX_RPC_ENDPOINTS);
      expect(rpc.map((e) => e.endpoint)).toEqual(
        Array.from({ length: MAX_RPC_ENDPOINTS }, (_, i) => ref(`https://n${i}.example`))
      );
      expect(rpc.map((e) => e.provider)).toEqual(
        Array.from({ length: MAX_RPC_ENDPOINTS }, (_, i) => i)
      );
    });

    test('each URL is checked for its chain; one that fails is left out, its provider kept by the others', () => {
      const urls = ['https://a.example', 'https://a.example/', 'https://b.example'];
      expect(rpcPairs(gnosis(urls))).toEqual(urls.map((url) => ({ chainId: 100, url })));
      const { rpc, ref } = snapshotRpc(urls, {
        allows: (_chainId, url) => url !== 'https://a.example',
      });
      expect(rpc).toEqual([
        entry(ref, 'https://a.example/', 0),
        entry(ref, 'https://b.example', 1),
      ]);
    });

    // cored 0.44.0 refuses a chain whose RPC entries name a provider for
    // some and not the others: one left out would count as a provider of
    // its own (freedom-core #665). Main names one for every entry.
    test('every entry of every chain names its provider, as the core reads the snapshot', () => {
      const urls = [
        'https://mine.example/rpc',
        'not a url',
        'https://a.example',
        'https://a.example/',
        'http://localhost:8545',
        'https://gnosis.drpc.org',
        'https://b.example',
      ];
      const base = registry();
      const withGnosis = registry({
        getEndpoints: (chainId, role) =>
          String(chainId) === '100' && role === 'rpc' ? urls : base.getEndpoints(chainId, role),
      });
      const filters = [
        undefined,
        // A provider's first URL and another provider's only one left out.
        (_chainId, url) => url !== 'https://a.example' && url !== 'https://b.example',
      ];
      for (const allows of filters) {
        const snapshot = buildChainSnapshot(
          new ChainReferences(),
          sources({ registry: withGnosis }),
          { allows }
        );
        const { chains } = JSON.parse(JSON.stringify(snapshot));
        expect(chains.find((chain) => chain.chain_id === 100).rpc).toHaveLength(
          allows ? urls.length - 2 : urls.length
        );
        for (const chain of chains) {
          for (const e of chain.rpc) {
            expect(Number.isSafeInteger(e.provider) && e.provider >= 0).toBe(true);
          }
        }
      }
    });
  });

  test("the quorum's raw values for k, m and timeoutMs, own ones only", () => {
    expect(wireQuorum({ k: '4', m: null, timeoutMs: 'x', anchor: 'latest' })).toEqual({
      k: '4',
      m: null,
      timeout_ms: 'x',
    });
    expect(wireQuorum(Object.assign(Object.create({ k: 9 }), { timeout_ms: 1 }))).toEqual({});
    expect(wireQuorum(null)).toBeNull();
  });

  test("Direct's user-configured endpoints, as the router tells them", () => {
    const reg = registry({
      getEndpointSources: () => [
        { id: 'keyed', keyed: true, coverage: { 1: 'https://k.example' } },
        { id: 'mine', keyed: false, coverage: { 1: 'https://mine.example' } },
        { id: 'builtin', keyed: false, coverage: { 1: 'https://builtin.example' } },
      ],
      getEndpointSourceList: () => [
        { id: 'mine', builtin: false, removed: false, keyed: false },
        { id: 'builtin', builtin: true, removed: false, keyed: false },
      ],
    });
    expect(isUserConfiguredRpc(reg, 1, 'https://mine.example')).toBe(true);
    expect(isUserConfiguredRpc(reg, 1, 'https://builtin.example')).toBe(false);
    expect(isUserConfiguredRpc(reg, 1, 'https://k.example')).toBe(false);
    expect(isUserConfiguredRpc(reg, 1, 'https://other.example')).toBe(false);
  });
});

describe('ChainConfig', () => {
  const unavailable = () => Object.assign(new Error('unavailable'), { code: 'core_unavailable' });
  const configured = (params, base = 1) => ({
    generations: Object.fromEntries(params.chains.map((c) => [String(c.chain_id), base])),
  });

  /** A client whose core processes answer as `answer` says: `start()` makes
   * a ready one, `end()` its child's exit, `exit()` the client's event. */
  function fakeClient(
    answer = (method, params) => (method === 'chain.configure' ? configured(params) : {})
  ) {
    const client = new EventEmitter();
    client.sent = []; // [process, method, params, context, options]
    let number = 0;
    client.start = () => {
      number += 1;
      client.current = { number, ended: false };
      client.hello = { protocol: 2 };
      client.emit('ready', client.hello);
    };
    client.end = () => {
      client.current.ended = true;
    };
    client.exit = () => {
      client.current = null;
      client.hello = null;
      client.emit('exit', {});
    };
    client.serves = (gen) => Boolean(gen) && gen === client.current && !gen.ended;
    client.requestTo = jest.fn(async (gen, method, params, context, options) => {
      if (!client.serves(gen)) throw unavailable();
      client.sent.push([gen.number, method, params, context, options]);
      return answer(method, params, gen.number);
    });
    return client;
  }

  const methods = (client) => client.sent.map(([n, m]) => `${n}:${m}`);
  const make = (client, extra = {}) =>
    new ChainConfig({ client, sources: sources(extra), log: { warn: jest.fn() }, checks: null });

  test('each handshake configures, then sends each Myotis chain readiness, under a new key', async () => {
    const client = fakeClient();
    const config = make(client);
    client.start();
    const gen = await config.whenServing();
    expect(gen).toBe(client.current);
    expect(methods(client)).toEqual([
      '1:chain.configure',
      '1:chain.availability',
      '1:chain.availability',
    ]);
    const [, , params, context, options] = client.sent[0];
    expect(context).toEqual({ caller: 'shell' });
    expect(options).toEqual({ watchdogMs: CONTROL_WATCHDOG_MS });
    expect(client.sent.slice(1).map(([, , p]) => p)).toEqual([
      { chain_id: 1, ready: true },
      { chain_id: 100, ready: false },
    ]);
    // The generations the core reported, by chain.
    expect([1, 100, 777, 8453].map((id) => config.generation(id))).toEqual([1, 1, 1, 1]);
    // A chain the core doesn't configure has no current generation.
    expect(config.generation(137)).toBe(Infinity);
    // The executors' view of a reference: the chain it names.
    const ref = params.chains[1].rpc[0].endpoint;
    expect(config.endpoint(ref)).toEqual({ url: 'https://user.gno.example', chainId: 100 });
    expect(config.endpointUrl(ref, gen)).toBe('https://user.gno.example');
    // A new core process: a new key, new references, generations afresh.
    client.exit();
    expect(config.endpoint(ref)).toBeNull();
    expect(config.generation(1)).toBe(Infinity);
    client.start();
    await config.whenServing();
    expect(client.sent[3][2].chains[1].rpc[0].endpoint).not.toBe(ref);
    // The process that made a reply still maps it.
    expect(config.endpointUrl(ref, gen)).toBe('https://user.gno.example');
  });

  test('a registry change goes in order, and a chain the change removes has no generation', async () => {
    let chains = registry().getAllNetworks();
    const client = fakeClient((method, params) =>
      method === 'chain.configure' ? configured(params, client.sent.length) : {}
    );
    const config = make(client, { registry: registry({ getAllNetworks: () => chains }) });
    await config.configure();
    // Nothing goes without a core.
    expect(client.sent).toEqual([]);
    client.start();
    const gen = await config.whenServing();
    expect(config.generation(8453)).toBe(1);
    chains = { 1: chains[1] };
    await config.configure();
    expect(methods(client).slice(-1)).toEqual(['1:chain.configure']);
    expect(client.sent.at(-1)[2].chains.map((c) => c.chain_id)).toEqual([1]);
    expect(config.generation(1)).toBe(4);
    expect(config.generation(8453)).toBe(Infinity);
    // Fencing: a reply made under a generation main has moved past was
    // overtaken; one made without the chain (0) was not.
    expect(config.overtaken(gen, 1, 1)).toBe(true);
    expect(config.overtaken(gen, 1, 4)).toBe(false);
    expect(config.overtaken(gen, 1, 5)).toBe(false);
    expect(config.overtaken(gen, 8453, 1)).toBe(true);
    expect(config.overtaken(gen, 8453, 0)).toBe(false);
    expect(config.overtaken(gen, 137, 0)).toBe(false);
    expect(config.overtaken(gen, 1, undefined)).toBe(false);
    expect(config.overtaken({}, 1, 1)).toBe(false);
  });

  test('a Myotis transition sends readiness as it stands when sent', async () => {
    const ready = { 1: true, 100: false };
    const client = fakeClient();
    const config = make(client, { myotis: myotis(ready) });
    client.start();
    await config.whenServing();
    ready[100] = true;
    await config.availability();
    expect(client.sent.slice(-2).map(([, , p]) => p)).toEqual([
      { chain_id: 1, ready: true },
      { chain_id: 100, ready: true },
    ]);
  });

  test('a control in flight makes the process busy until it settles', async () => {
    let release;
    const client = fakeClient((method, params) => {
      if (method === 'chain.configure' && client.sent.length > 3) {
        return new Promise((resolve) => {
          release = () => resolve(configured(params, 2));
        });
      }
      return method === 'chain.configure' ? configured(params) : {};
    });
    const config = make(client);
    client.start();
    const gen = await config.whenServing();
    expect(config.idle(gen)).toBe(true);
    const change = config.configure();
    expect(config.idle(gen)).toBe(false);
    await new Promise(setImmediate);
    release();
    await change;
    expect(config.idle(gen)).toBe(true);
    expect(config.generation(1)).toBe(2);
    // Another process's generation is never idle here.
    expect(config.idle({})).toBe(false);
  });

  test('a failed control is owed: nothing is served until it goes', async () => {
    let fail = false;
    const client = fakeClient((method, params) => {
      if (fail && method === 'chain.configure') {
        throw Object.assign(new Error('x'), { code: 'invalid_argument' });
      }
      return method === 'chain.configure' ? configured(params) : {};
    });
    const config = make(client);
    client.start();
    const gen = await config.whenServing();
    fail = true;
    await expect(config.configure()).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(config.idle(gen)).toBe(false);
    // Still failing: no process to serve.
    expect(await config.whenServing()).toBeNull();
    fail = false;
    expect(await config.whenServing()).toBe(gen);
    expect(config.idle(gen)).toBe(true);
    expect(methods(client).slice(-1)).toEqual(['1:chain.configure']);
  });

  test("the first snapshot waits for this start's built-in chains, and lists them", async () => {
    // Before the start's list the registry has none of them
    // (networks/core-builtins.js); the snapshot is built once it has.
    let read;
    const list = new Promise((resolve) => (read = resolve));
    let networks = { 777: registry().getAllNetworks()[777] };
    const reg = registry({
      getAllNetworks: () => networks,
      builtinsReadyFor: jest.fn(() => list),
    });
    const client = fakeClient();
    const config = make(client, { registry: reg });
    client.start();
    const serving = config.whenServing();
    await new Promise((resolve) => setImmediate(resolve));
    expect(methods(client)).toEqual([]);
    networks = registry().getAllNetworks();
    read();
    expect(await serving).toBe(client.current);
    // Asked for this start, by its generation.
    expect(reg.builtinsReadyFor).toHaveBeenCalledWith(client.current);
    expect(client.sent[0][2].chains.map((c) => c.chain_id)).toEqual([1, 100, 777, 8453]);
  });

  describe('a start without a valid list (freedom-core #784)', () => {
    const refused = () => Object.assign(new Error('too old'), { code: 'builtins_unsupported' });
    /** A registry gated on `outcome` for each start: 'ready', 'failed' or a pending promise. */
    function gated(gates) {
      return registry({ builtinsReadyFor: jest.fn((gen) => gates(gen)) });
    }
    function withChecks(client, reg) {
      const checks = {
        sync: jest.fn(),
        settled: jest.fn(async () => {}),
        reset: jest.fn(),
        allows: () => true,
        check: jest.fn(),
      };
      const config = new ChainConfig({ client, sources: sources({ registry: reg }), log: { warn: jest.fn() }, checks });
      return { config, checks };
    }

    test('configures nothing, at first or later: no snapshot, no endpoint sync, no availability', async () => {
      const reg = gated(() => Promise.reject(refused()));
      const client = fakeClient();
      const { config, checks } = withChecks(client, reg);
      client.start();
      expect(await config.whenServing()).toBeNull();
      // Refreshes queued after the failure: an RPC key or a setting changed,
      // a Myotis transition, endpoint checks that joined.
      await expect(config.configure()).rejects.toMatchObject({ code: 'builtins_unsupported' });
      await expect(config.availability()).rejects.toMatchObject({ code: 'builtins_unsupported' });
      expect(await config.whenServing()).toBeNull();
      expect(methods(client)).toEqual([]);
      expect(checks.sync).not.toHaveBeenCalled();
    });

    test('a refresh queued while the read is under way waits for it, then goes with the list', async () => {
      let read;
      const pending = new Promise((resolve) => (read = resolve));
      const reg = gated(() => pending);
      const client = fakeClient();
      const config = make(client, { registry: reg });
      client.start();
      const refreshed = config.configure();
      await new Promise((resolve) => setImmediate(resolve));
      expect(methods(client)).toEqual([]);
      read();
      await refreshed;
      expect(methods(client)).toEqual(['1:chain.configure', '1:chain.availability', '1:chain.availability', '1:chain.configure']);
    });

    test('a refresh queued while the read is under way sends nothing when it fails', async () => {
      let fail;
      const pending = new Promise((_resolve, reject) => (fail = reject));
      pending.catch(() => {});
      const client = fakeClient();
      const config = make(client, { registry: gated(() => pending) });
      client.start();
      const refreshed = config.configure();
      fail(refused());
      await expect(refreshed).rejects.toMatchObject({ code: 'builtins_unsupported' });
      expect(methods(client)).toEqual([]);
    });

    test("a restart waits for its own read, whatever the list before: a refresh sends nothing meanwhile", async () => {
      const reads = new Map();
      const reg = gated((gen) => {
        if (!reads.has(gen)) {
          let resolve;
          const promise = new Promise((res) => (resolve = res));
          reads.set(gen, { promise, resolve });
        }
        return reads.get(gen).promise;
      });
      const client = fakeClient();
      const config = make(client, { registry: reg });
      client.start();
      const first = client.current;
      const serving = config.whenServing();
      await new Promise((resolve) => setImmediate(resolve));
      reads.get(first).resolve();
      expect(await serving).toBe(first);
      client.exit();
      client.start();
      config.configure().catch(() => {});
      config.availability().catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      // Nothing for the new start until its own list is read.
      expect(methods(client).filter((m) => m.startsWith('2:'))).toEqual([]);
      reads.get(client.current).resolve();
      expect(await config.whenServing()).toBe(client.current);
      expect(methods(client).filter((m) => m.startsWith('2:'))[0]).toBe('2:chain.configure');
    });
  });

  test('a failed initialization is retried by the next waiter', async () => {
    let fail = true;
    const client = fakeClient((method, params) => {
      if (fail && method === 'chain.configure') throw unavailable();
      return method === 'chain.configure' ? configured(params) : {};
    });
    const config = make(client);
    client.start();
    const waiting = [config.whenServing(), config.whenServing()];
    await Promise.resolve();
    fail = false;
    expect(await Promise.all(waiting)).toEqual([client.current, client.current]);
    expect(methods(client)).toEqual([
      '1:chain.configure',
      '1:chain.configure',
      '1:chain.availability',
      '1:chain.availability',
    ]);
  });

  test('an initialized process whose child has exited serves nothing', async () => {
    const client = fakeClient();
    const config = make(client);
    client.start();
    await config.whenServing();
    client.end();
    expect(await config.whenServing()).toBeNull();
    client.exit();
    client.start();
    expect(await config.whenServing()).toBe(client.current);
  });

  test('a generation the core reports never moves back within a process', async () => {
    const client = fakeClient();
    const config = make(client);
    client.start();
    await config.whenServing();
    config.adopt(config.core, { generations: { 1: 7, x: 3, 100: 'two' } });
    config.adopt(config.core, { generations: { 1: 2 } });
    expect(config.generation(1)).toBe(7);
    expect(config.generation(100)).toBe(Infinity);
  });
});

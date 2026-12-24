// Migration test matrix — migrateLegacyConfig is pure, so these are plain
// input/output assertions, no mocks. The 11 cases mirror the matrix in
// research/wallet-colibri-integration.md "Step 1 — implementation plan".

const { migrateLegacyConfig, isFormerBuiltinCopy } = require('./migration');
const SHIPPED_SOURCES = require('../../shared/endpoint-sources.json');

// Stand-in for endpoint-sources.json: 3 mainnet keyless rpc sources, plus a
// keyed + prover source. eth-publicnode was on the legacy default public-RPC
// list, at PublicNode's former URL; eth-pocket and eth-sentio became
// builtins after it.
const BUILTIN_SOURCES = {
  'eth-publicnode': { role: 'rpc', keyed: false, coverage: { '1': 'https://ethereum-rpc.publicnode.com' } },
  'eth-pocket': { role: 'rpc', keyed: false, coverage: { '1': 'https://eth.api.pocket.network' } },
  'eth-sentio': { role: 'rpc', keyed: false, coverage: { '1': 'https://mainnet.rpc.sentio.xyz' } },
  alchemy: { role: 'rpc', keyed: true, coverage: { '1': 'https://eth.alchemy.example/{API_KEY}' } },
  'colibri-corpus': { role: 'prover', keyed: false, coverage: { '1': 'https://prover.example' } },
};
// The legacy settings store's default public-RPC list, as a settings.json
// that never edited it still holds it.
const DEFAULT_LIST = [
  'https://ethereum.publicnode.com',
  'https://1rpc.io/eth',
  'https://eth.drpc.org',
  'https://eth-mainnet.public.blastapi.io',
  'https://eth.merkle.io',
  'https://cloudflare-eth.com',
  'https://rpc.ankr.com/eth',
  'https://rpc.flashbots.net',
  'https://eth.llamarpc.com',
];

const run = (settings = {}, customChains = {}) =>
  migrateLegacyConfig({ settings, customChains, builtinSources: BUILTIN_SOURCES });

const EMPTY = { networks: {}, endpointSources: {}, removedSources: [] };

describe('migrateLegacyConfig — the 11-case matrix', () => {
  test('1. fresh install (no settings) → empty result', () => {
    expect(run()).toEqual(EMPTY);
  });

  test('2. quorum-era user, no customization → empty result (colibri default)', () => {
    const result = run({
      enableEnsCustomRpc: false,
      enableEnsQuorum: true,
      ensQuorumK: 3,
      ensQuorumM: 2,
      ensQuorumTimeoutMs: 5000,
      ensBlockAnchor: 'latest',
      ensBlockAnchorTtlMs: 30000,
      ensPublicRpcProviders: DEFAULT_LIST,
      blockUnverifiedEns: true,
    });
    expect(result).toEqual(EMPTY);
  });

  test('3. quorum-era + edited public-RPC list → diff (removed builtins + added user source)', () => {
    const result = run({ ensPublicRpcProviders: ['https://my-own-rpc.example'] });
    expect(result.removedSources).toEqual(['eth-publicnode']);
    const added = Object.values(result.endpointSources);
    expect(added).toEqual([
      { role: 'rpc', keyed: false, coverage: { '1': 'https://my-own-rpc.example' } },
    ]);
  });

  test('4. quorum-era + custom RPC → direct strategy + a migrated endpoint source', () => {
    const result = run({ enableEnsCustomRpc: true, ensRpcUrl: 'http://localhost:8545' });
    expect(result.networks['1']).toEqual({
      verification: {
        primary: 'direct',
        order: ['myotis', 'direct', 'quorum'],
        preferVerified: false,
      },
    });
    expect(result.endpointSources['migrated-eth-custom']).toEqual({
      role: 'rpc',
      keyed: false,
      coverage: { '1': 'http://localhost:8545' },
    });
  });

  test('5. quorum-era + enableEnsQuorum=false → ignored, upgraded to colibri (empty)', () => {
    expect(run({ enableEnsQuorum: false })).toEqual(EMPTY);
  });

  test('6. quorum-era + tuned quorum params → networks[1].quorum carries the full block', () => {
    const result = run({ ensQuorumK: 5, ensQuorumM: 3 });
    expect(result.networks['1'].quorum).toEqual({
      k: 5,
      m: 3,
      timeoutMs: 5000,
      anchor: 'latest',
      anchorTtlMs: 30000,
    });
  });

  test('7. migration never emits keyed sources (API keys stay the registry’s concern)', () => {
    const result = run({ enableEnsCustomRpc: true, ensRpcUrl: 'http://localhost:8545' });
    expect(Object.values(result.endpointSources).every((s) => s.keyed === false)).toBe(true);
  });

  test('8. custom-chain rpcUrls are not migrated (load() surfaces them as catalog sources)', () => {
    const result = run({}, {
      '8453': { chainId: 8453, name: 'Base', rpcUrls: ['https://base.example', 'https://base2.example'] },
    });
    // The chain's rpcUrls stay on its custom-chains.json definition;
    // copying them here would double them against load()'s catalog: sources.
    expect(result.endpointSources).toEqual({});
  });

  test('9. kolibri-era dev settings are tolerated and mapped', () => {
    expect(run({ ensResolutionMethod: 'quorum' }).networks['1']).toEqual({
      verification: {
        primary: 'quorum',
        order: ['myotis', 'quorum'],
        preferVerified: false,
      },
    });
    expect(run({ ensResolutionMethod: 'custom-rpc' }).networks['1']).toEqual({
      verification: {
        primary: 'direct',
        order: ['myotis', 'direct', 'quorum'],
        preferVerified: false,
      },
    });
    // 'colibri' equals the builtin default → no override emitted
    expect(run({ ensResolutionMethod: 'colibri' })).toEqual(EMPTY);
    // ZK explicitly off is the only zkProof case worth recording
    expect(run({ ensColibriZkProof: false }).networks['1']).toEqual({ zkProof: false });
  });

  test('10. blockUnverifiedEns is not network config — never appears in the output', () => {
    const result = run({ blockUnverifiedEns: false, enableEnsCustomRpc: true, ensRpcUrl: 'http://x' });
    expect(JSON.stringify(result)).not.toContain('blockUnverified');
  });

  test('11. deterministic — same input migrates to a deep-equal result', () => {
    // True once-only idempotency is enforced a layer up (network-registry
    // skips migration when network-config.json already exists); here we
    // just pin that the pure function has no hidden nondeterminism.
    const settings = {
      enableEnsCustomRpc: true,
      ensRpcUrl: 'http://localhost:8545',
      ensQuorumK: 5,
      ensPublicRpcProviders: ['https://ethereum.publicnode.com', 'https://extra.example'],
    };
    expect(run(settings)).toEqual(run(settings));
  });

  test('an empty public-RPC list is no customization (legacy fell back to defaults)', () => {
    expect(run({ ensPublicRpcProviders: [] })).toEqual(EMPTY);
  });

  // Builtins leave the catalog (Ankr's endpoint asked for an API key; on
  // 2026-12-08 seven mainnet servers stalled or failed name lookups). A saved
  // legacy default list still names them; that is not the user adding them.
  test('a former builtin RPC in a saved list is neither a user source nor a change', () => {
    expect(run({ ensPublicRpcProviders: DEFAULT_LIST })).toEqual(EMPTY);
    const edited = run({
      ensPublicRpcProviders: [
        'https://rpc.ankr.com/eth',
        'https://eth-mainnet.public.blastapi.io',
        'https://cloudflare-eth.com',
        'https://my-own-rpc.example',
      ],
    });
    expect(edited.removedSources).toEqual(['eth-publicnode']);
    expect(Object.values(edited.endpointSources).map((s) => s.coverage['1'])).toEqual([
      'https://my-own-rpc.example',
    ]);
  });

  test("PublicNode's former URL keeps the builtin, at its current URL", () => {
    const result = run({
      ensPublicRpcProviders: ['https://ethereum.publicnode.com', 'https://my-own-rpc.example'],
    });
    expect(result.removedSources).not.toContain('eth-publicnode');
    expect(Object.values(result.endpointSources).map((s) => s.coverage['1'])).toEqual([
      'https://my-own-rpc.example',
    ]);
  });

  test('a builtin added after the legacy default was never on the list, so it is not taken off', () => {
    const result = run({ ensPublicRpcProviders: ['https://my-own-rpc.example'] });
    expect(result.removedSources).not.toContain('eth-pocket');
    expect(result.removedSources).not.toContain('eth-sentio');
    expect(Object.values(result.endpointSources)).toEqual([
      { role: 'rpc', keyed: false, coverage: { '1': 'https://my-own-rpc.example' } },
    ]);
  });

  test('a list naming only servers that left the builtins still drops what it left out', () => {
    // PublicNode is off the list, so it stays off, the same as with an own
    // URL beside the departed servers; the builtins added since stay on.
    const departedOnly = run({
      ensPublicRpcProviders: [
        'https://cloudflare-eth.com',
        'https://eth-mainnet.public.blastapi.io',
      ],
    });
    expect(departedOnly).toEqual({ ...EMPTY, removedSources: ['eth-publicnode'] });
    const withOwn = run({
      ensPublicRpcProviders: [
        'https://cloudflare-eth.com',
        'https://eth-mainnet.public.blastapi.io',
        'https://my-own-rpc.example',
      ],
    });
    expect(withOwn.removedSources).toEqual(departedOnly.removedSources);
    // Naming PublicNode beside them keeps it.
    expect(
      run({
        ensPublicRpcProviders: ['https://cloudflare-eth.com', 'https://ethereum.publicnode.com'],
      })
    ).toEqual(EMPTY);
  });

  test('the legacy default minus PublicNode takes PublicNode off', () => {
    const result = run({
      ensPublicRpcProviders: DEFAULT_LIST.filter(
        (url) => url !== 'https://ethereum.publicnode.com'
      ),
    });
    expect(result).toEqual({ ...EMPTY, removedSources: ['eth-publicnode'] });
  });

  test('a list naming only Ankr reads as empty and keeps every builtin, as on release/0.8.9', () => {
    // release/0.8.9 dropped Ankr (retired, keyed) before diffing, so this
    // list was empty there and changed nothing.
    expect(run({ ensPublicRpcProviders: ['https://rpc.ankr.com/eth'] })).toEqual(EMPTY);
    expect(run({ ensPublicRpcProviders: [' https://rpc.ankr.com/eth ', ''] })).toEqual(EMPTY);
    expect(
      migrateLegacyConfig({
        settings: { ensPublicRpcProviders: ['https://rpc.ankr.com/eth'] },
        builtinSources: SHIPPED_SOURCES,
      })
    ).toEqual(EMPTY);
    // Beside another departed server it still counts for nothing: that list
    // takes PublicNode off, exactly as without Ankr.
    expect(
      run({ ensPublicRpcProviders: ['https://rpc.ankr.com/eth', 'https://cloudflare-eth.com'] })
    ).toEqual({ ...EMPTY, removedSources: ['eth-publicnode'] });
  });

  test('against the shipped catalog, the legacy default list migrates to nothing', () => {
    const shipped = (settings) => migrateLegacyConfig({ settings, builtinSources: SHIPPED_SOURCES });
    expect(shipped({ ensPublicRpcProviders: DEFAULT_LIST })).toEqual(EMPTY);
    // A list that left PublicNode out keeps it off, even when the rest of it
    // names only servers that left the builtins.
    expect(
      shipped({
        ensPublicRpcProviders: DEFAULT_LIST.filter(
          (url) => url !== 'https://ethereum.publicnode.com'
        ),
      })
    ).toEqual({ ...EMPTY, removedSources: ['eth-publicnode'] });
    expect(shipped({ ensPublicRpcProviders: ['https://eth-mainnet.public.blastapi.io'] })).toEqual({
      ...EMPTY,
      removedSources: ['eth-publicnode'],
    });
    // Only what the legacy default named can come off; the rest stays on.
    const edited = shipped({ ensPublicRpcProviders: ['https://my-own-rpc.example'] });
    expect(edited.removedSources).toEqual(['eth-publicnode']);
    expect(Object.keys(edited.endpointSources)).toEqual(['migrated-eth-rpc-0']);
  });

  test('against the shipped catalog, no saved list leaves the mainnet pool empty', () => {
    const keyless = Object.entries(SHIPPED_SOURCES)
      .filter(([, src]) => src.role === 'rpc' && !src.keyed && src.coverage['1'])
      .map(([id]) => id);
    const lists = [
      DEFAULT_LIST,
      DEFAULT_LIST.filter((url) => url !== 'https://ethereum.publicnode.com'),
      ['https://eth-mainnet.public.blastapi.io'],
      ['https://cloudflare-eth.com', 'https://eth.merkle.io'],
      ['https://ethereum.publicnode.com'],
      ['https://my-own-rpc.example'],
    ];
    for (const list of lists) {
      const { removedSources } = migrateLegacyConfig({
        settings: { ensPublicRpcProviders: list },
        builtinSources: SHIPPED_SOURCES,
      });
      // PublicNode is the one shipped builtin the legacy default named.
      expect(removedSources.filter((id) => id !== 'eth-publicnode')).toEqual([]);
      expect(keyless.filter((id) => !removedSources.includes(id)).length).toBeGreaterThan(0);
    }
  });
});

describe('isFormerBuiltinCopy', () => {
  const rpc = (url) => ({ role: 'rpc', keyed: false, coverage: { '1': url } });

  test('a source under a former builtin id that repeats its former URL is a copy', () => {
    expect(isFormerBuiltinCopy('eth-cloudflare', rpc('https://cloudflare-eth.com'))).toBe(true);
    expect(isFormerBuiltinCopy('eth-merkle', rpc(' https://eth.merkle.io '))).toBe(true);
    expect(isFormerBuiltinCopy('eth-publicnode', rpc('https://ethereum.publicnode.com'))).toBe(true);
    expect(isFormerBuiltinCopy('eth-blastapi', rpc('https://eth-mainnet.public.blastapi.io'))).toBe(
      true
    );
  });

  test("a URL of the user's own, another id or another chain is not a copy", () => {
    expect(isFormerBuiltinCopy('eth-cloudflare', rpc('https://node.mine.example'))).toBe(false);
    expect(isFormerBuiltinCopy('user-1', rpc('https://cloudflare-eth.com'))).toBe(false);
    expect(isFormerBuiltinCopy('eth-merkle', rpc('https://cloudflare-eth.com'))).toBe(false);
    expect(
      isFormerBuiltinCopy('eth-merkle', {
        role: 'rpc',
        keyed: false,
        coverage: { '1': 'https://eth.merkle.io', '100': 'https://gnosis.mine.example' },
      })
    ).toBe(false);
    expect(
      isFormerBuiltinCopy('eth-publicnode', rpc('https://ethereum-rpc.publicnode.com'))
    ).toBe(false);
    expect(isFormerBuiltinCopy('eth-merkle', { role: 'rpc', keyed: false, coverage: {} })).toBe(
      false
    );
    expect(isFormerBuiltinCopy('toString', rpc('https://eth.merkle.io'))).toBe(false);
  });

  test('no shipped builtin is a former builtin at its current URL', () => {
    for (const [id, source] of Object.entries(SHIPPED_SOURCES)) {
      expect(isFormerBuiltinCopy(id, source)).toBe(false);
    }
  });
});

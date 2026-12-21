const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const {
  verifyCheckpoint,
  checkpointQuorum,
  headerRoot,
  fetchBytes,
  MAX_PROOF_BYTES,
  MAX_METADATA_BYTES,
  SEEDED_CLIENT_STATE,
  PROPOSAL_STAGGER_MS,
} = require('./checkpoint-verifier-worker');
const { CHECKPOINT_NETWORKS, MAX_AGE_MS } = require('./checkpoint-verifier');

const NOW = Date.UTC(2026, 8, 14, 21);
function fixture(chainId = 1) {
  const config = CHECKPOINT_NETWORKS[chainId];
  const slot =
    Math.floor((NOW / 1000 - config.genesis) / config.secondsPerSlot / config.slotsPerEpoch) *
      config.slotsPerEpoch -
    config.slotsPerEpoch;
  const header = {
    slot: '0x' + slot.toString(16),
    proposerIndex: '0x123',
    parentRoot: '0x' + '11'.repeat(32),
    stateRoot: '0x' + '22'.repeat(32),
    bodyRoot: '0x' + '33'.repeat(32),
  };
  const decoded = {
    sync_data: {
      pubkeys: Array(512).fill('0x' + '44'.repeat(48)),
      checkpoint: {
        header,
        aggregate_pubkey: '0x' + '44'.repeat(48),
        proof: ['0x' + '55'.repeat(32)],
      },
    },
  };
  const finality = {
    data: { finalized: { epoch: String(slot / config.slotsPerEpoch), root: headerRoot(header) } },
  };
  let verify;
  let verifyFailure;
  let requestUrl;
  let storage;
  let clientConfig;
  const runtime = {
    clientVersion: 196608,
    Strategy: { VerifiedOnly: 0 },
    Colibri: class {
      static async register_storage(value) {
        storage = value;
      }
      constructor(value) {
        clientConfig = value;
      }
      async verifyProof(_method, _params, proof) {
        verify = proof;
        await clientConfig.fetch(
          requestUrl || config.source + '/eth/v1/beacon/blocks/' + slot + '/root'
        );
        if (verifyFailure) throw verifyFailure;
        return { number: '0x1' };
      }
      destroy() {}
    },
    decode_proof: jest.fn(async () => decoded),
  };
  const fetch = jest.fn(async (url) => {
    if (url === config.prover) return new Response(Buffer.from('bounded test proof'));
    if (url.endsWith('finality_checkpoints')) return new Response(JSON.stringify(finality));
    return new Response(JSON.stringify({ data: { root: headerRoot(header) },
      ...(config.beaconSources?.some(source => url.startsWith(source))
        ? { finalized: true, execution_optimistic: false } : {}),
    }));
  });
  return {
    config,
    decoded,
    finality,
    header,
    slot,
    runtime,
    fetch,
    dependencies: { runtime, fetch, now: () => NOW },
    failVerification: (error) => {
      verifyFailure = error;
    },
    trustUrl: (value) => {
      requestUrl = value;
    },
    get verifyBytes() {
      return verify;
    },
    get storage() {
      return storage;
    },
    get clientConfig() {
      return clientConfig;
    },
  };
}

describe('checkpoint proof/finality policy', () => {
  test('a runtime without an encoded client version fails before requesting evidence', async () => {
    const f = fixture();
    f.runtime.clientVersion = undefined;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_INCOMPATIBLE',
    });
    expect(f.fetch).not.toHaveBeenCalled();
  });
  test.each([1, 100])(
    'requires exact checkpoint and explicit finality for chain %i',
    async (chainId) => {
      const f = fixture(chainId);
      const result = await verifyCheckpoint(chainId, f.dependencies);
      expect(result).toEqual({
        schemaVersion: 2,
        chainId,
        network: f.config.network,
        root: headerRoot(f.header),
        slot: f.slot,
        sources: f.config.sources.slice(0, f.config.participants),
        verifiedAt: NOW,
        finalizedEpoch: f.slot / f.config.slotsPerEpoch,
      });
      expect(f.runtime.decode_proof).toHaveBeenCalledWith(f.verifyBytes);
      const proofRequest = f.fetch.mock.calls.find(([url]) => url === f.config.prover);
      expect(JSON.parse(proofRequest[1].body)).toEqual({
        method: 'eth_getBlockByNumber',
        params: ['latest', false],
        version: 196608, // 3.0.0; requesting v2 proofs breaks the v3 verifier.
        zk_proof: true,
      });
      expect(f.clientConfig).toMatchObject({
        checkpointz: [f.config.source],
        beacon_apis: [],
        prover: [],
      });
      expect(f.fetch).toHaveBeenCalledTimes(1 + 2 * f.config.participants);
      for (const [, options] of f.fetch.mock.calls) expect(options.redirect).toBe('error');
    }
  );

  test('a decoded proof with an invalid signature is a mismatch', async () => {
    const f = fixture();
    f.failVerification(new Error('invalid zk_proof!'));
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
    expect(f.runtime.decode_proof).toHaveBeenCalledTimes(1);
  });

  test('service outage remains unavailable even when Colibri wraps the fetch error', async () => {
    const f = fixture();
    f.fetch.mockImplementation(async (url) => {
      if (url === f.config.prover) return new Response('proof');
      throw new Error('offline');
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
  });

  test.each(['{"error":"busy"}', '<html>Maintenance</html>', 'malformed proof'])(
    'an undecodable HTTP-200 prover body is unavailable: %s',
    async (body) => {
      const f = fixture();
      f.fetch.mockResolvedValue(new Response(body));
      f.runtime.decode_proof.mockRejectedValue(new Error('Unknown proof format'));
      await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
        code: 'CHECKPOINT_UNAVAILABLE',
      });
      expect(f.verifyBytes).toBeUndefined();
      expect(f.fetch).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['root', '<html>Maintenance</html>'],
    ['root', '{"error":"busy"}'],
    ['root', '{"data":{"root":"truncated"}}'],
    ['finality', '<html>Maintenance</html>'],
    ['finality', 'null'],
    ['finality', '{"data":{"finalized":{"epoch":"bad","root":"bad"}}}'],
  ])('malformed authority %s response is unavailable: %s', async (endpoint, body) => {
    const f = fixture();
    const originalFetch = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url) => {
      if (url !== f.config.prover && (url.endsWith('finality_checkpoints') === (endpoint === 'finality'))) {
        return new Response(body);
      }
      return originalFetch(url);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
  });

  test('successful verification without a trust lookup is an incompatible runtime', async () => {
    const f = fixture();
    f.runtime.Colibri.prototype.verifyProof = async () => ({ number: '0x1' });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_INCOMPATIBLE',
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  test('quorum evidence refused during interception is never verified as success', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url) => {
      if (url !== f.config.prover && !url.endsWith('finality_checkpoints')) {
        return new Response(JSON.stringify({ execution_optimistic: true, data: { root: headerRoot(f.header) } }));
      }
      return original(url);
    });
    // A future runtime could swallow the interception failure and still report
    // a verified proof; the recorded transport error must still decide.
    f.runtime.Colibri.prototype.verifyProof = async function verifyProof() {
      try {
        await f.clientConfig.fetch(`${f.config.source}/eth/v1/beacon/blocks/${f.slot}/root`);
      } catch {
        /* swallowed by the runtime */
      }
      return { number: '0x1' };
    };
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_CONFLICT',
    });
  });

  test('a runtime without the required decoder is incompatible before any request', async () => {
    const f = fixture();
    f.runtime.decode_proof = undefined;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_INCOMPATIBLE',
    });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  test('unapproved fallback host is never contacted', async () => {
    const f = fixture();
    f.trustUrl(f.config.prover + '/eth/v1/beacon/blocks/' + f.slot + '/root');
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  test('a later finalized root is retryable, not reported as a proof conflict', async () => {
    const f = fixture();
    f.finality.data.finalized.epoch = String(Number(f.finality.data.finalized.epoch) + 1);
    f.finality.data.finalized.root = '0x' + '99'.repeat(32);
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
  });

  test('conflicting root at the same finalized epoch fails as mismatch', async () => {
    const f = fixture();
    f.finality.data.finalized.root = '0x' + '99'.repeat(32);
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_CONFLICT',
    });
  });

  test.each([[true, 'CHECKPOINT_QUORUM_CONFLICT'], ['false', 'CHECKPOINT_QUORUM_UNAVAILABLE']])(
    'optimistic or mistyped metadata %p is not accepted',
    async (value, code) => {
      const f = fixture();
      f.finality.execution_optimistic = value;
      await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({ code });
    }
  );

  test('missing modern committee-binding variant is rejected', async () => {
    const f = fixture();
    delete f.decoded.sync_data.checkpoint.aggregate_pubkey;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
  });

  test('a root fetched at a different slot cannot authorize the header', async () => {
    const f = fixture();
    f.trustUrl(f.config.source + '/eth/v1/beacon/blocks/' + (f.slot - 1) + '/root');
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
  });

  test('one-hour age is enforced even if proof verification succeeds', async () => {
    const f = fixture();
    f.dependencies.now = () => NOW + MAX_AGE_MS;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_STALE',
    });
  });

  test('a future checkpoint fails as clock mismatch', async () => {
    const f = fixture();
    f.dependencies.now = () => (f.config.genesis + f.slot * f.config.secondsPerSlot) * 1000 - 1;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_CLOCK',
    });
  });

  test('a finalized epoch in the future is rejected', async () => {
    const f = fixture();
    f.finality.data.finalized.epoch = String(Number(f.finality.data.finalized.epoch) + 100);
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_CLOCK',
    });
  });


  test.each([0, 1, 2])('Ethereum recovers with authority %i offline', async (index) => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => url.startsWith(f.config.sources[index])
      ? Promise.reject(new Error('offline')) : original(url));
    const result = await verifyCheckpoint(1, f.dependencies);
    expect(result.sources).toEqual(f.config.sources.slice(0, 3).filter((_, i) => i !== index));
  });

  test.each([0, 1, 2])('Gnosis verifies with authority %i offline, including historical Beacon votes', async (index) => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    const diagnostics = [];
    f.dependencies.onDiagnostic = value => diagnostics.push(value);
    f.fetch.mockImplementation(url => {
      if (url.startsWith(f.config.sources[index])) return Promise.resolve(new Response('down', { status: 503 }));
      if (url.startsWith(f.config.sources[2]) && url.endsWith('finality_checkpoints')) {
        return Promise.resolve(new Response(JSON.stringify({ finalized: false, execution_optimistic: false,
          data: { finalized: { epoch: String(f.slot / 16 + 1), root: '0x' + '99'.repeat(32) } },
        })));
      }
      return original(url);
    });
    const result = await verifyCheckpoint(100, f.dependencies);
    expect(result.sources).toEqual(f.config.sources.filter((_, i) => i !== index));
    expect(f.fetch.mock.calls.some(([url]) => url.endsWith('/slots'))).toBe(false);
    expect(diagnostics).toContainEqual(expect.objectContaining({ source: f.config.sources[index],
      outcome: 'CHECKPOINT_UNAVAILABLE', stage: 'block-root', failure: 'http', httpStatus: 503 }));
    expect(diagnostics.filter(value => value.outcome === 'vote')).toHaveLength(2);
  });

  test.each([
    [{}, 'CHECKPOINT_QUORUM_UNAVAILABLE'],
    [{ finalized: true }, 'CHECKPOINT_QUORUM_UNAVAILABLE'],
    [{ finalized: false, execution_optimistic: false }, 'CHECKPOINT_QUORUM_UNAVAILABLE'],
    [{ finalized: 'true', execution_optimistic: false }, 'CHECKPOINT_QUORUM_UNAVAILABLE'],
    [{ finalized: true, execution_optimistic: true }, 'CHECKPOINT_QUORUM_CONFLICT'],
    [{ finalized: true, execution_optimistic: 'false' }, 'CHECKPOINT_QUORUM_UNAVAILABLE'],
  ])('Beacon root flags %j cannot vote without explicit finality and execution verification', async (flags, code) => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(url => {
      if (url.startsWith(f.config.sources[1])) return Promise.reject(new Error('offline'));
      if (url.startsWith(f.config.sources[2]) && url.endsWith('/root')) {
        return Promise.resolve(new Response(JSON.stringify({ ...flags, data: { root: headerRoot(f.header) } })));
      }
      return original(url);
    });
    await expect(verifyCheckpoint(100, f.dependencies)).rejects.toMatchObject({ code });
  });

  test.each(['same-epoch-conflict', 'behind', 'future'])('Beacon finalized flag cannot bypass %s', async variant => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(url => {
      if (url.startsWith(f.config.sources[1])) return Promise.reject(new Error('offline'));
      if (url.startsWith(f.config.sources[2]) && url.endsWith('finality_checkpoints')) {
        return Promise.resolve(new Response(JSON.stringify({ data: { finalized: {
          epoch: String(f.slot / 16 + (variant === 'behind' ? -1 : variant === 'future' ? 100 : 0)),
          root: '0x' + '99'.repeat(32),
        } } })));
      }
      return original(url);
    });
    await expect(verifyCheckpoint(100, f.dependencies)).rejects.toMatchObject({
      code: variant === 'same-epoch-conflict' ? 'CHECKPOINT_QUORUM_CONFLICT' : 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
  });

  test('a Gnosis quorum containing PublicNode cannot bypass an invalid Colibri proof', async () => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(url => url.startsWith(f.config.sources[0])
      ? Promise.reject(new Error('offline')) : original(url));
    f.failVerification(new Error('invalid proof'));
    await expect(verifyCheckpoint(100, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_MISMATCH' });
  });

  test('malformed source JSON has bounded diagnostics; diagnostic failure cannot veto other votes', async () => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    const diagnostics = [];
    f.dependencies.onDiagnostic = value => { diagnostics.push(value); throw new Error('logging failed'); };
    f.fetch.mockImplementation(url => url.startsWith(f.config.sources[0])
      ? Promise.resolve(new Response('<html>secret upstream response</html>')) : original(url));
    await expect(verifyCheckpoint(100, f.dependencies)).resolves.toMatchObject({ sources: f.config.sources.slice(1) });
    expect(diagnostics).toContainEqual(expect.objectContaining({ failure: 'invalid-json', stage: 'block-root' }));
    expect(JSON.stringify(diagnostics)).not.toContain('secret');
  });

  test.each([1, 100])('chain %i never accepts one vote', async (chainId) => {
    const f = fixture(chainId);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => url === f.config.prover || url.startsWith(f.config.sources[0])
      ? original(url) : Promise.reject(new Error('offline')));
    await expect(verifyCheckpoint(chainId, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
  });

  test.each([1, 100])('chain %i distinguishes an actual split from missing votes', async (chainId) => {
    const f = fixture(chainId);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => {
      if (url.startsWith(f.config.sources[1])) {
        return Promise.resolve(new Response(JSON.stringify(url.endsWith('finality_checkpoints')
          ? { data: { finalized: { epoch: f.finality.data.finalized.epoch, root: '0x' + '99'.repeat(32) } } }
          : { data: { root: '0x' + '99'.repeat(32) } })));
      }
      if (f.config.sources.slice(2).some((source) => url.startsWith(source))) return Promise.reject(new Error('offline'));
      return original(url);
    });
    await expect(verifyCheckpoint(chainId, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_QUORUM_CONFLICT' });
  });

  test('two unavailable original candidates are replaced from the wider pool', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => f.config.sources.slice(0, 2).some((source) => url.startsWith(source))
      ? Promise.reject(new Error('offline')) : original(url));
    const result = await verifyCheckpoint(1, f.dependencies);
    expect(result.sources).toEqual(f.config.sources.slice(2, 5));
    const contacted = new Set(f.fetch.mock.calls.filter(([url]) => url !== f.config.prover).map(([url]) => new URL(url).origin));
    expect([...contacted]).toEqual(f.config.sources.slice(0, 5));
  });

  test('exhausts all seven candidates without accepting a lone vote', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => url === f.config.prover || url.startsWith(f.config.sources[6])
      ? original(url) : Promise.reject(new Error('offline')));
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_QUORUM_UNAVAILABLE' });
    expect(new Set(f.fetch.mock.calls.filter(([url]) => url !== f.config.prover).map(([url]) => new URL(url).origin)).size).toBe(7);
  });

  test('three disagreeing participants are never replaced by agreeable reserves', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => {
      const index = f.config.sources.findIndex((source) => url.startsWith(source));
      if (index < 0 || index > 2) return original(url);
      const root = '0x' + String(index + 1).repeat(64);
      return Promise.resolve(new Response(JSON.stringify(url.endsWith('finality_checkpoints')
        ? { data: { finalized: { epoch: f.finality.data.finalized.epoch, root } } }
        : { data: { root } })));
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_QUORUM_CONFLICT' });
    expect(f.fetch).toHaveBeenCalledTimes(7);
    expect(f.fetch.mock.calls.some(([url]) => f.config.sources.slice(3).some((source) => url.startsWith(source)))).toBe(false);
  });

  test('retains a dissenting vote while replacing an unavailable participant', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => {
      if (url.startsWith(f.config.sources[0])) return Promise.resolve(new Response(JSON.stringify(url.endsWith('finality_checkpoints')
        ? { data: { finalized: { epoch: f.finality.data.finalized.epoch, root: '0x' + '99'.repeat(32) } } }
        : { data: { root: '0x' + '99'.repeat(32) } })));
      if (url.startsWith(f.config.sources[1])) return Promise.reject(new Error('offline'));
      return original(url);
    });
    expect((await verifyCheckpoint(1, f.dependencies)).sources).toEqual(f.config.sources.slice(2, 4));
    expect(f.fetch).toHaveBeenCalledTimes(9);
  });

  test('contradictory evidence occupies a seat and is not discarded for a reserve', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => {
      if (f.config.sources.slice(0, 2).some((source) => url.startsWith(source)) && url.endsWith('finality_checkpoints')) {
        return Promise.resolve(new Response(JSON.stringify({ data: { finalized: {
          epoch: f.finality.data.finalized.epoch, root: '0x' + '99'.repeat(32),
        } } })));
      }
      return original(url);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_QUORUM_CONFLICT' });
    expect(f.fetch).toHaveBeenCalledTimes(7);
  });

  test('two matching Ethereum votes tolerate one dissenting authority', async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => url.startsWith(f.config.sources[0])
      ? Promise.resolve(new Response(JSON.stringify(url.endsWith('finality_checkpoints')
        ? { data: { finalized: { epoch: f.finality.data.finalized.epoch, root: '0x' + '99'.repeat(32) } } }
        : { data: { root: '0x' + '99'.repeat(32) } }))) : original(url));
    const result = await verifyCheckpoint(1, f.dependencies);
    expect(result.sources).toEqual(f.config.sources.slice(1, 3));
  });

  test('aligned finalized history permits different latest epochs without comparing unrelated roots', async () => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation((url) => {
      if (!url.startsWith(f.config.sources[1])) return original(url);
      if (url.endsWith('finality_checkpoints')) return Promise.resolve(new Response(JSON.stringify({
        data: { finalized: { epoch: String(f.slot / 16 + 1), root: '0x' + '99'.repeat(32) } },
      })));
      if (url.endsWith('/slots')) return Promise.resolve(new Response(JSON.stringify({ data: { slots: [
        { slot: String(f.slot), block_root: headerRoot(f.header) },
      ] } })));
      return original(url);
    });
    await expect(verifyCheckpoint(100, f.dependencies)).resolves.toMatchObject({ sources: f.config.sources.slice(0, f.config.participants) });
  });

  test.each(['missing', 'conflicting', 'duplicate'])('finalized history %s never supplies a vote', async (variant) => {
    const f = fixture(100);
    const original = f.fetch.getMockImplementation();
    const entry = { slot: f.slot, block_root: headerRoot(f.header) };
    f.fetch.mockImplementation((url) => {
      if (url.startsWith(f.config.sources[2])) return Promise.reject(new Error('offline'));
      if (!url.startsWith(f.config.sources[1])) return original(url);
      if (url.endsWith('finality_checkpoints')) return Promise.resolve(new Response(JSON.stringify({
        data: { finalized: { epoch: String(f.slot / 16 + 1), root: '0x' + '99'.repeat(32) } },
      })));
      if (url.endsWith('/slots')) return Promise.resolve(new Response(JSON.stringify({ data: { slots:
        variant === 'missing' ? [] : variant === 'duplicate' ? [entry, entry] : [{ ...entry, block_root: '0x' + '99'.repeat(32) }],
      } })));
      return original(url);
    });
    await expect(verifyCheckpoint(100, f.dependencies)).rejects.toMatchObject({
      code: variant === 'missing' ? 'CHECKPOINT_QUORUM_UNAVAILABLE' : 'CHECKPOINT_QUORUM_CONFLICT',
    });
  });

  test('repeated Colibri lookups reuse votes, not extra voter identities', async () => {
    const f = fixture(100);
    const originalVerify = f.runtime.Colibri.prototype.verifyProof;
    f.runtime.Colibri.prototype.verifyProof = async function (...args) {
      await originalVerify.apply(this, args);
      return originalVerify.apply(this, args);
    };
    await verifyCheckpoint(100, f.dependencies);
    expect(f.fetch).toHaveBeenCalledTimes(7);
  });

  test('all authorities agreeing cannot override invalid Colibri proof', async () => {
    const f = fixture();
    f.failVerification(new Error('invalid zk proof'));
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({ code: 'CHECKPOINT_MISMATCH' });
    expect(f.fetch).toHaveBeenCalledTimes(7);
  });

  test('all authority requests retain HTTPS origins and reject redirects', async () => {
    const f = fixture();
    await checkpointQuorum(f.slot, f.config, f.fetch, () => NOW);
    for (const [url, options] of f.fetch.mock.calls) {
      expect(f.config.sources).toContain(new URL(url).origin);
      expect(options.redirect).toBe('error');
      expect(options.method).toBe('GET');
    }
  });

  test('storage is cleared after an attempt', async () => {
    const f = fixture();
    await verifyCheckpoint(1, f.dependencies);
    expect(f.storage.get('unused')).toBeNull();
  });

  test.each(['1', 11155111])(
    'wrong chain configuration %p is rejected before loading runtime',
    async (chainId) => {
      await expect(verifyCheckpoint(chainId, {})).rejects.toMatchObject({
        code: 'CHECKPOINT_MISMATCH',
      });
    }
  );
});

describe('bounded HTTP bodies', () => {
  test('a silent source times out with a bounded diagnostic', async () => {
    jest.useFakeTimers();
    try {
      const fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      const result = fetchBytes(fetch, 'https://test.invalid', {}, MAX_METADATA_BYTES);
      const assertion = expect(result).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE', failure: 'timeout' });
      await jest.advanceTimersByTimeAsync(20000);
      await assertion;
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });
  test('rejects oversized Content-Length before reading it', async () => {
    const response = new Response('x', {
      headers: { 'content-length': String(MAX_PROOF_BYTES + 1) },
    });
    await expect(
      fetchBytes(async () => response, 'https://test.invalid', {}, MAX_PROOF_BYTES)
    ).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
  });

  test.each([MAX_METADATA_BYTES, MAX_PROOF_BYTES])(
    'enforces streaming limit %i without Content-Length',
    async (limit) => {
      const response = new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(limit));
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
        })
      );
      await expect(
        fetchBytes(async () => response, 'https://test.invalid', {}, limit)
      ).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
    }
  );

  test('metadata at the limit is read exactly', async () => {
    const bytes = Buffer.alloc(MAX_METADATA_BYTES, 65);
    await expect(
      fetchBytes(async () => new Response(bytes), 'https://test.invalid', {}, MAX_METADATA_BYTES)
    ).resolves.toEqual(bytes);
  });

  test('HTTP failure is availability failure, without verifier evidence', async () => {
    await expect(
      fetchBytes(
        async () => new Response('unavailable', { status: 503 }),
        'https://test.invalid',
        {},
        MAX_METADATA_BYTES
      )
    ).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
  });
});

// A prover that sends no sync data at all (#1541: no ZK sync proof for this
// client version) gets a second request seeded with the quorum's checkpoint.
function seededFixture(chainId = 1) {
  const f = fixture(chainId);
  const proofs = [];
  const seeded = {
    sync_data: { bootstrap: { header: { beacon: { ...f.header } } }, update: [] },
  };
  f.runtime.decode_proof.mockImplementation(async () => (proofs.length === 1 ? { sync_data: null } : seeded));
  const original = f.fetch.getMockImplementation();
  f.fetch.mockImplementation(async (url, options) => {
    if (url === f.config.prover) {
      proofs.push(JSON.parse(options.body));
      return new Response(Buffer.from('bounded test proof ' + proofs.length));
    }
    return original(url, options);
  });
  // The real verifier asks for nothing on this path (it checks the bootstrap
  // against the trusted checkpoint itself).
  f.runtime.Colibri.prototype.verifyProof = async function verifyProof(_method, _params, proof) {
    f.verified = proof;
    return { number: '0x1' };
  };
  return Object.assign(f, { proofs, seeded });
}

describe('seeded recovery when the prover sends no sync data', () => {
  test.each([1, 100])('seeds Colibri with the quorum checkpoint on chain %i', async (chainId) => {
    const f = seededFixture(chainId);
    const root = headerRoot(f.header);
    const result = await verifyCheckpoint(chainId, f.dependencies);
    expect(result).toEqual({
      schemaVersion: 2,
      chainId,
      network: f.config.network,
      root,
      slot: f.slot,
      sources: f.config.sources.slice(0, f.config.participants),
      verifiedAt: NOW,
      finalizedEpoch: f.slot / f.config.slotsPerEpoch,
    });
    expect(f.proofs).toEqual([
      { method: 'eth_getBlockByNumber', params: ['latest', false], version: 196608, zk_proof: true },
      {
        method: 'eth_getBlockByNumber',
        params: ['latest', false],
        version: 196608,
        c4: SEEDED_CLIENT_STATE + root.slice(2),
      },
    ]);
    expect(SEEDED_CLIENT_STATE).toBe('0x02');
    // Only the seeded proof is verified, by a client that starts from the
    // quorum's root and refuses ZK sync data.
    expect(f.verified.toString()).toBe('bounded test proof 2');
    expect(f.clientConfig).toMatchObject({
      chainId,
      trusted_checkpoint: root,
      zk_proof: false,
      checkpointz: [f.config.source],
      beacon_apis: [],
      prover: [],
    });
    expect(f.clientConfig.trusted_checkpoint).toMatch(/^0x[0-9a-f]{64}$/);
    // No endpoint beyond the ones the ZK path's quorum reads: one finality
    // read and one block root propose the slot, then each voter's block root
    // and finality.
    const gets = f.fetch.mock.calls.map(([url]) => url).filter((url) => url !== f.config.prover);
    for (const url of gets) {
      expect(new URL(url).pathname).toMatch(
        /^\/eth\/v1\/beacon\/(?:blocks\/[0-9]+\/root|states\/head\/finality_checkpoints)$/
      );
    }
    expect(gets).toHaveLength(2 + 2 * f.config.participants);
    for (const [, options] of f.fetch.mock.calls) expect(options.redirect).toBe('error');
  });

  test('the seed is the quorum root in canonical form, whatever case a source answers in', async () => {
    const f = seededFixture();
    const root = headerRoot(f.header);
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/root')) {
        return new Response(JSON.stringify({ data: { root: '0x' + root.slice(2).toUpperCase() } }));
      }
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).resolves.toMatchObject({ root });
    expect(f.clientConfig.trusted_checkpoint).toBe(root);
    expect(f.proofs[1].c4).toBe('0x02' + root.slice(2));
  });

  test('a ZK proof that fails verification is never retried from a seed', async () => {
    const f = fixture();
    f.failVerification(new Error('unregistered zk program hash!'));
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
    expect(f.fetch.mock.calls.filter(([url]) => url === f.config.prover)).toHaveLength(1);
    expect(f.clientConfig).not.toHaveProperty('trusted_checkpoint');
  });

  test('sync data of any other shape stays on the ZK path and fails there', async () => {
    const f = seededFixture();
    f.runtime.decode_proof.mockImplementation(async () => f.seeded);
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_INCOMPATIBLE',
    });
    expect(f.proofs).toHaveLength(1);
  });

  test('a seed the quorum does not endorse requests no seeded proof', async () => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/root')) throw new Error('offline');
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
    expect(f.proofs).toHaveLength(1);
    expect(f.verified).toBeUndefined();
  });

  test('the next source proposes when the first one cannot say what is finalized', async () => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    let proposals = 0;
    f.fetch.mockImplementation(async (url, options) => {
      if (url === f.config.sources[0] + '/eth/v1/beacon/states/head/finality_checkpoints' && proposals++ === 0) {
        return new Response('<html>Maintenance</html>');
      }
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).resolves.toMatchObject({ slot: f.slot });
    expect(f.fetch.mock.calls.map(([url]) => url)).toContain(
      f.config.sources[1] + '/eth/v1/beacon/states/head/finality_checkpoints'
    );
  });

  test.each([1, 100])(
    'an empty first slot of the finalized epoch seeds from the checkpoint block before it on chain %i',
    async (chainId) => {
      const f = seededFixture(chainId);
      // Slot f.slot is empty: the finalized checkpoint is the last block before
      // it, two slots earlier. Every source answers 404 for the empty slots.
      const slot = f.slot - 2;
      const header = { ...f.header, slot: '0x' + slot.toString(16) };
      const root = headerRoot(header);
      f.finality.data.finalized.root = root;
      f.seeded.sync_data.bootstrap.header.beacon = { ...header };
      const original = f.fetch.getMockImplementation();
      f.fetch.mockImplementation(async (url, options) => {
        if (/\/blocks\/[0-9]+\/root$/.test(url)) {
          const asked = Number(url.split('/').at(-2));
          // A beacon node answers 404 for a slot with no block, Checkpointz 500.
          if (asked > slot) {
            return f.config.beaconSources?.some((source) => url.startsWith(source))
              ? new Response('{"message":"NOT_FOUND"}', { status: 404 })
              : new Response('{"code":500,"message":"block not found"}', { status: 500 });
          }
          if (asked === slot) {
            return new Response(JSON.stringify({ data: { root },
              ...(f.config.beaconSources?.some((source) => url.startsWith(source))
                ? { finalized: true, execution_optimistic: false } : {}),
            }));
          }
        }
        return original(url, options);
      });
      const result = await verifyCheckpoint(chainId, f.dependencies);
      expect(result).toMatchObject({ root, slot, finalizedEpoch: f.slot / f.config.slotsPerEpoch });
      expect(f.proofs[1].c4).toBe(SEEDED_CLIENT_STATE + root.slice(2));
      expect(f.clientConfig.trusted_checkpoint).toBe(root);
      // The quorum is asked about the checkpoint block's slot, never the empty one.
      const voted = f.fetch.mock.calls.map(([url]) => url)
        .filter((url) => url.endsWith('/root') && !url.startsWith(f.config.sources[0]));
      expect(voted.every((url) => url.endsWith(`/blocks/${slot}/root`))).toBe(true);
    }
  );

  test('a proposer whose block root is not its finalized root does not propose', async () => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url === `${f.config.sources[0]}/eth/v1/beacon/blocks/${f.slot}/root`) {
        return new Response(JSON.stringify({ data: { root: '0x' + '66'.repeat(32) } }));
      }
      return original(url, options);
    });
    // Source 1 proposes instead; source 0's own vote then dissents, and
    // sources 1 and 2 still make the quorum.
    await expect(verifyCheckpoint(1, f.dependencies)).resolves.toMatchObject({ slot: f.slot });
    expect(f.fetch.mock.calls.map(([url]) => url)).toContain(
      f.config.sources[1] + '/eth/v1/beacon/states/head/finality_checkpoints'
    );
  });

  test('a source failing in any other way while walking back does not propose', async () => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/root')) return new Response('{}', { status: 503 });
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
    const perSource = f.fetch.mock.calls.filter(([url]) =>
      url.startsWith(f.config.sources[0]) && url.endsWith('/root'));
    expect(perSource).toHaveLength(1);
  });

  test.each([404, 500])('no block within an epoch of the finalized epoch start (HTTP %i) proposes nothing', async (status) => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/root')) return new Response('{}', { status });
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
    // Each source walks back at most one epoch's worth of slots.
    const perSource = f.fetch.mock.calls.filter(([url]) =>
      url.startsWith(f.config.sources[0]) && url.endsWith('/root'));
    expect(perSource).toHaveLength(f.config.slotsPerEpoch);
    expect(f.proofs).toHaveLength(1);
  });

  test('a proposer that hangs holds up the seed for the stagger, not a request timeout', async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const f = seededFixture();
      const original = f.fetch.getMockImplementation();
      const hung = f.config.sources[0] + '/eth/v1/beacon/states/head/finality_checkpoints';
      f.fetch.mockImplementation((url, options) => {
        if (url === hung) {
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        return original(url, options);
      });
      const result = verifyCheckpoint(1, f.dependencies);
      result.catch(() => {});
      await jest.advanceTimersByTimeAsync(PROPOSAL_STAGGER_MS - 1);
      expect(f.fetch.mock.calls.map(([url]) => url)).not.toContain(
        f.config.sources[1] + '/eth/v1/beacon/states/head/finality_checkpoints'
      );
      await jest.advanceTimersByTimeAsync(1);
      // The next source proposes once the stagger runs out; the quorum then
      // starts at once instead of 20 s later.
      expect(f.fetch.mock.calls.map(([url]) => url)).toContain(
        f.config.sources[1] + '/eth/v1/beacon/states/head/finality_checkpoints'
      );
      await jest.advanceTimersByTimeAsync(1);
      expect(f.fetch.mock.calls.some(([url]) =>
        url === `${f.config.sources[2]}/eth/v1/beacon/blocks/${f.slot}/root`)).toBe(true);
      // The hung source still occupies a quorum seat until its own timeout,
      // as on the ZK path; the attempt then completes.
      await jest.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toMatchObject({ slot: f.slot });
    } finally {
      jest.useRealTimers();
    }
  });

  test('no source able to propose a checkpoint is unavailable', async () => {
    const f = seededFixture();
    const original = f.fetch.getMockImplementation();
    f.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('finality_checkpoints')) return new Response('{"data":{"finalized":{"epoch":"bad"}}}');
      return original(url, options);
    });
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_QUORUM_UNAVAILABLE',
    });
    expect(f.proofs).toHaveLength(1);
  });

  test.each([
    ['another block as bootstrap', (seeded) => { seeded.sync_data.bootstrap.header.beacon.bodyRoot = '0x' + '77'.repeat(32); }],
    ['another slot as bootstrap', (seeded) => { seeded.sync_data.bootstrap.header.beacon.slot = '0x1'; }],
    ['no bootstrap (ZK sync data instead)', (seeded) => { seeded.sync_data = { vk_hash: '0x' + '00'.repeat(32) }; }],
    ['no sync data again', (seeded) => { seeded.sync_data = null; }],
    ['no update list', (seeded) => { delete seeded.sync_data.update; }],
  ])('a seeded proof with %s is rejected before Colibri sees it', async (_label, mutate) => {
    const f = seededFixture();
    mutate(f.seeded);
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
    expect(f.verified).toBeUndefined();
  });

  test('a seeded proof Colibri rejects is a mismatch', async () => {
    const f = seededFixture();
    f.runtime.Colibri.prototype.verifyProof = async () => {
      throw new Error('Bootstrap header blockhash does not match trusted checkpoint');
    };
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
  });

  test('a stale seeded proof is stale', async () => {
    const f = seededFixture();
    f.runtime.Colibri.prototype.verifyProof = async () => {
      throw new Error('proof for latest too old');
    };
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_STALE',
    });
  });

  test('the seeded client may still only ask for quorum-checked block roots', async () => {
    const f = seededFixture();
    f.runtime.Colibri.prototype.verifyProof = async function verifyProof() {
      await f.clientConfig.fetch(
        `${f.config.source}/eth/v1/beacon/light_client/bootstrap/${headerRoot(f.header)}`
      );
      return { number: '0x1' };
    };
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_MISMATCH',
    });
  });

  test('a seed older than an hour is stale even when every check passes', async () => {
    const f = seededFixture();
    f.dependencies.now = () => NOW + MAX_AGE_MS;
    await expect(verifyCheckpoint(1, f.dependencies)).rejects.toMatchObject({
      code: 'CHECKPOINT_STALE',
    });
  });
});

// Use the actual pinned WASM in a fresh process; do not confuse mocked policy
// checks above with cryptographic verification. Responses are public captures,
// and the clock is restored to capture time so this test is deterministic/offline.
// Each authority's actual response is replayed separately. These tests make no
// network requests; the capture script records the live quorum observations.
describe('captured proofs with the real Colibri WASM', () => {
  beforeAll(() => {
    // These captures qualify this exact verifier/API, not a semver-compatible build.
    expect(require('@corpus-core/colibri-stateless/package.json').version).toBe('3.2.5');
  });
  test('real Gnosis proof requires PublicNode historical finality when Gnosis Checkpointz is offline', () => {
    const dir = path.resolve(__dirname, '../../../docs/audits/evidence/gnosis-recovery-2026-09/capture-3.2.5');
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { verifyCheckpoint } = require(${JSON.stringify(path.join(__dirname, 'checkpoint-verifier-worker.js'))});
      const dir = ${JSON.stringify(dir)};
      const original = JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json')));
      const responses = JSON.parse(fs.readFileSync(path.join(dir, 'responses.json')));
      const proof = fs.readFileSync(path.join(dir, 'proof.ssz'));
      Date.now = () => original.verifiedAt;
      const fetch = (stripFinality, corrupt) => async (url, options) => {
        if (options.method === 'POST') {
          const bytes = Buffer.from(proof);
          if (corrupt) bytes[bytes.length - 1] ^= 1;
          return new Response(bytes);
        }
        if (!responses[url]) throw new Error('Provider offline in capture');
        const response = responses[url];
        const body = JSON.parse(response.body);
        if (stripFinality && url.startsWith('https://gnosis-beacon-api.publicnode.com/') && url.endsWith('/root'))
          delete body.finalized;
        return new Response(JSON.stringify(body), { status: response.status });
      };
      (async () => {
        const good = await verifyCheckpoint(100, { fetch: fetch(false, false) });
        let missingFinality, corrupt;
        try { await verifyCheckpoint(100, { fetch: fetch(true, false) }); } catch (e) { missingFinality = e.code; }
        try { await verifyCheckpoint(100, { fetch: fetch(false, true) }); } catch (e) { corrupt = e.code; }
        console.log(JSON.stringify({ good, missingFinality, corrupt }));
      })().catch(e => { console.error(e); process.exitCode = 1; });
    `;
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 })
      .trim().split('\n').at(-1));
    expect(result.good).toEqual(JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json'))));
    expect(result.good.sources).toContain('https://gnosis-beacon-api.publicnode.com');
    expect(result.missingFinality).toBe('CHECKPOINT_QUORUM_UNAVAILABLE');
    expect(result.corrupt).toBe('CHECKPOINT_MISMATCH');
  }, 40000);
  test.each(['mainnet', 'gnosis'])(
    '%s proof verifies; corruption, wrong chain, stale, legacy and pre-rotation proofs reject',
    (network) => {
      const dir = path.resolve(
        __dirname,
        '../../../docs/audits/evidence/colibri-v3-2026-09/captures-3.2.5/' + network
      );
      // Captured on 3.0.0, before the provers rotated the ZK sync guest
      // (Colibri 3.2.5 pins the new program). Replayed at its own capture
      // time with its own quorum answers, it must no longer verify.
      const preRotationDir = path.resolve(
        __dirname,
        '../../../docs/audits/evidence/colibri-v3-2026-09/captures/' + network
      );
      const legacyProofPath = path.resolve(
        __dirname,
        '../../../docs/audits/evidence/myotis-recovery-spike-2026-09/captures/' +
          network + '-finalized/proof.ssz'
      );
      const workerPath = path.join(__dirname, 'checkpoint-verifier-worker.js');
      expect(fs.existsSync(path.join(dir, 'proof.ssz'))).toBe(true);
      const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const {verifyCheckpoint} = require(${JSON.stringify(workerPath)});
      const dir = ${JSON.stringify(dir)};
      const preRotationDir = ${JSON.stringify(preRotationDir)};
      const original = JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json')));
      const proof = fs.readFileSync(path.join(dir, 'proof.ssz'));
      const responses = JSON.parse(fs.readFileSync(path.join(dir, 'responses.json')));
      const prover = require('./src/main/myotis/checkpoint-verifier').CHECKPOINT_NETWORKS[original.chainId].prover;
      const fetch = async (url) => {
        if (url === prover) return new Response(proof);
        const response = responses[url];
        if (!response) throw new Error('Uncaptured request: ' + url);
        return new Response(response.body, {status: response.status});
      };
      (async () => {
        let preRotation;
        {
          const old = JSON.parse(fs.readFileSync(path.join(preRotationDir, 'verified-checkpoint.json')));
          const oldProof = fs.readFileSync(path.join(preRotationDir, 'proof.ssz'));
          const oldResponses = JSON.parse(fs.readFileSync(path.join(preRotationDir, 'responses.json')));
          Date.now = () => old.verifiedAt;
          const oldFetch = async (url) => {
            if (url === prover) return new Response(oldProof);
            const response = oldResponses[url];
            if (!response) throw new Error('Uncaptured request: ' + url);
            return new Response(response.body, {status: response.status});
          };
          try { await verifyCheckpoint(old.chainId, {fetch: oldFetch}); } catch(e) { preRotation=e.code; }
        }
        Date.now = () => original.verifiedAt;
        const good = await verifyCheckpoint(original.chainId, {fetch});
        let corrupt, wrongChain, stale, legacy;
        const malformed = [];
        for (const body of ['{"error":"busy"}', '<html>Maintenance</html>', 'malformed proof']) {
          try { await verifyCheckpoint(original.chainId, {fetch: async () => new Response(body)}); }
          catch(e) { malformed.push(e.code); }
        }
        const badProof = Buffer.from(proof); badProof[badProof.length - 1] ^= 1;
        const badFetch = async (url) => url === prover ? new Response(badProof) : fetch(url);
        try { await verifyCheckpoint(original.chainId, {fetch: badFetch}); } catch(e) { corrupt=e.code; }
        // Supply the same wrong-network proof AND metadata to the other chain's
        // endpoints: rejection must not be caused merely by a missing fixture.
        const proofForAnyProver = async (url, options) => {
          if (options.method === 'POST') return new Response(proof);
          const entry = Object.entries(responses).find(([recorded]) => new URL(recorded).pathname === new URL(url).pathname);
          if (!entry) throw new Error('Uncaptured wrong-chain request: ' + url);
          return new Response(entry[1].body, {status: entry[1].status});
        };
        try { await verifyCheckpoint(original.chainId === 1 ? 100 : 1, {fetch: proofForAnyProver}); } catch(e) { wrongChain=e.code; }
        const legacyProof = fs.readFileSync(${JSON.stringify(legacyProofPath)});
        try { await verifyCheckpoint(original.chainId, {fetch: async () => new Response(legacyProof)}); } catch(e) { legacy=e.code; }
        Date.now = () => original.verifiedAt + 120000;
        try { await verifyCheckpoint(original.chainId, {fetch}); } catch(e) { stale=e.code; }
        console.log(JSON.stringify({good, corrupt, wrongChain, stale, legacy, malformed, preRotation}));
      })().catch(e => { console.error(e); process.exitCode=1; });
    `;
      const result = JSON.parse(
        execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 })
          .trim()
          .split('\n')
          .at(-1)
      );
      expect(result.good.network).toBe(network);
      const original = JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json')));
      expect(result.good).toMatchObject({ root: original.root, slot: original.slot, sources: original.sources });
      expect(result.corrupt).toBe('CHECKPOINT_MISMATCH');
      expect(result.stale).toBe('CHECKPOINT_STALE');
      expect(result.legacy).toBe('CHECKPOINT_UNAVAILABLE');
      expect(result.preRotation).toBe('CHECKPOINT_MISMATCH');
      expect(result.malformed).toEqual(Array(3).fill('CHECKPOINT_UNAVAILABLE'));
      // Wrong-network metadata may fail the quorum clock check before the proof check.
      expect(['CHECKPOINT_MISMATCH', 'CHECKPOINT_CLOCK']).toContain(result.wrongChain);
    },
    40_000
  );
  test.each(['mainnet', 'gnosis'])(
    '%s recovers from a seed when the prover sends no sync data; tampering rejects',
    (network) => {
      const dir = path.resolve(
        __dirname,
        '../../../docs/audits/evidence/colibri-v3-2026-09/captures-seeded/' + network
      );
      const workerPath = path.join(__dirname, 'checkpoint-verifier-worker.js');
      const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const {verifyCheckpoint} = require(${JSON.stringify(workerPath)});
      const dir = ${JSON.stringify(dir)};
      const original = JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json')));
      const noSync = fs.readFileSync(path.join(dir, 'no-sync-proof.ssz'));
      const seeded = fs.readFileSync(path.join(dir, 'proof.ssz'));
      const responses = JSON.parse(fs.readFileSync(path.join(dir, 'responses.json')));
      const prover = require('./src/main/myotis/checkpoint-verifier').CHECKPOINT_NETWORKS[original.chainId].prover;
      const replay = ({ seededProof = seeded, rootFor = (body) => body } = {}) => {
        const bodies = [];
        const fetch = async (url, options) => {
          if (url === prover) {
            const body = JSON.parse(options.body);
            bodies.push(body);
            return new Response(body.c4 ? seededProof : noSync);
          }
          const response = responses[url];
          if (!response) throw new Error('Uncaptured request: ' + url);
          return new Response(rootFor(response.body), {status: response.status});
        };
        return { fetch, bodies };
      };
      (async () => {
        Date.now = () => original.verifiedAt;
        const run = replay();
        const good = await verifyCheckpoint(original.chainId, {fetch: run.fetch});
        let otherSeed, missingBootstrap, stale;
        // Flip a byte of the bootstrap's committee and of its branch. (Its
        // execution header is not checked and not used: the seed binds the
        // beacon header.)
        const { decode_proof } = require('./src/main/ens/colibri-runtime');
        const bootstrap = (await decode_proof(seeded)).sync_data.bootstrap;
        const corrupt = [];
        for (const hex of [bootstrap.currentSyncCommittee.pubkeys[7], bootstrap.currentSyncCommitteeBranch.at(-1)]) {
          const at = seeded.indexOf(Buffer.from(hex.slice(2), 'hex'));
          if (at < 0) throw new Error('bootstrap bytes not found');
          const bad = Buffer.from(seeded); bad[at + 5] ^= 1;
          try { await verifyCheckpoint(original.chainId, replay({ seededProof: bad })); corrupt.push('verified'); }
          catch(e) { corrupt.push(e.code); }
        }
        // Every authority endorses another root for the slot, as block root
        // and as finalized checkpoint: the seed moves, and the captured
        // bootstrap no longer starts from it.
        const other = '5a'.repeat(32);
        try {
          await verifyCheckpoint(original.chainId, replay({
            rootFor: (body) => body.split(original.root.slice(2)).join(other),
          }));
        } catch(e) { otherSeed=e.code; }
        try { await verifyCheckpoint(original.chainId, replay({ seededProof: noSync })); } catch(e) { missingBootstrap=e.code; }
        Date.now = () => original.verifiedAt + 120000;
        try { await verifyCheckpoint(original.chainId, replay()); } catch(e) { stale=e.code; }
        console.log(JSON.stringify({good, bodies: run.bodies, corrupt, otherSeed, missingBootstrap, stale}));
      })().catch(e => { console.error(e); process.exitCode=1; });
    `;
      const result = JSON.parse(
        execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 })
          .trim()
          .split('\n')
          .at(-1)
      );
      const original = JSON.parse(fs.readFileSync(path.join(dir, 'verified-checkpoint.json')));
      expect(result.good).toMatchObject({
        network, root: original.root, slot: original.slot, sources: original.sources,
      });
      expect(result.bodies).toHaveLength(2);
      expect(result.bodies[0]).toMatchObject({ zk_proof: true });
      expect(result.bodies[1]).toEqual({
        method: 'eth_getBlockByNumber',
        params: ['latest', false],
        version: 197125,
        c4: '0x02' + original.root.slice(2),
      });
      expect(result.corrupt).toEqual(['CHECKPOINT_MISMATCH', 'CHECKPOINT_MISMATCH']);
      expect(result.otherSeed).toBe('CHECKPOINT_MISMATCH');
      expect(result.missingBootstrap).toBe('CHECKPOINT_MISMATCH');
      expect(result.stale).toBe('CHECKPOINT_STALE');
    },
    40_000
  );
});

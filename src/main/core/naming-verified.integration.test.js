/**
 * shell.verified against the real freedom-cored binary. Skipped unless
 * FREEDOM_CORED_PATH points at a build, e.g.
 *   FREEDOM_CORED_PATH=…/freedom-core/target/debug/freedom-cored npx jest src/main/core
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CoreClient } = require('./core-client');
const { NamingConfig } = require('./naming-config');
const { registerNamingShell } = require('./naming-shell');
const { registerNamingVerified } = require('./naming-verified');

jest.mock('../ens-prefetch', () => ({ prefetchGatewayUrl: jest.fn() }));
jest.mock('../ipfs/gateway-transport', () => ({ netGatewayFetch: jest.fn() }));
// Myotis' verified EVM, under main's own record adapter (myotis-resolver.js):
// each Universal Resolver call answered as `mockEthCall` scripts it.
const mockEthCall = jest.fn();
jest.mock('../myotis/myotis-manager', () => ({
  isReady: () => true,
  getAvailabilityEpoch: () => 0,
  ethCall: (...args) => mockEthCall(...args),
}));

const binary = process.env.FREEDOM_CORED_PATH;
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {} };

// Myotis alone, enabled and ready: every lookup is a verified operation.
// (Colibri runs none, #1076.)
const sources = {
  ens: {
    getEffectiveRpcEndpoints: () => ['https://a.rpc.example'],
    getDirectRpcCandidate: () => ({ url: null }),
    resolutionPolicy: () => ({ order: ['myotis'] }),
  },
  tezos: { getRpcEndpoints: () => [] },
  registry: {
    getNetwork: () => ({ zkProof: true }),
    getEndpoints: () => [],
  },
  myotis: { isEnabled: () => true, isReady: () => true },
};

describeIfBinary('shell.verified with the real freedom-cored', () => {
  let root;
  let client;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-verified-'));
  });
  afterEach(async () => {
    await client?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function newClient() {
    return new CoreClient({
      spawn,
      command: binary,
      args: [
        'serve',
        '--data-dir',
        path.join(root, 'identity'),
        '--lock-dir',
        path.join(root, 'locks'),
        '--parent-pid',
        String(process.pid),
      ],
      log: quietLog,
      shellVersion: 'jest',
      grantRoot: root,
    });
  }

  // freedom-core #286 (main's #1076): from 0.12.0 the core has no Colibri
  // naming operation, so an order that names Colibri, with a prover for it,
  // skips it: main is asked no Colibri operation, and Myotis, next in the
  // order, answers with its own label.
  test('an order naming Colibri first asks main no Colibri operation: the next method answers', async () => {
    client = newClient();
    const asked = [];
    const handle = client.handle.bind(client);
    client.handle = (method, fn, ...rest) =>
      handle(
        method,
        method === 'shell.verified'
          ? (params, context) => {
              asked.push(params);
              return fn(params, context);
            }
          : fn,
        ...rest
      );
    const config = new NamingConfig({
      client,
      sources: {
        ...sources,
        ens: { ...sources.ens, resolutionPolicy: () => ({ order: ['colibri', 'myotis'] }) },
        registry: {
          getNetwork: () => ({ zkProof: true }),
          getEndpoints: (_chain, role) => (role === 'prover' ? ['https://prover.example'] : []),
        },
      },
      log: quietLog,
    });
    registerNamingShell(client, config, {
      hop: async () => ({ status: 500, headers: {}, body: Buffer.alloc(0) }),
    });
    const myotisRecord = jest.fn(async () => ({
      verified: true,
      blockNumber: 21_000_000,
      status: 'ok',
      dataHex: '0x',
    }));
    registerNamingVerified(client, config, { adapters: { myotisRecord } });
    await client.start();
    const gen = await config.whenServing();
    const reply = await client
      .requestTo(gen, 'naming.resolve_content', { name: 'vitalik.eth', private: false })
      .catch((e) => e);
    expect(reply.result).toMatchObject({
      type: 'not_found',
      reason: 'EMPTY_CONTENTHASH',
      trust: { level: 'verified', method: 'myotis' },
    });
    expect(asked.filter((params) => 'colibri' in params)).toEqual([]);
    expect(myotisRecord).toHaveBeenCalled();
  });

  // cored 0.40.0 (freedom-core #623, design 0004's "Address on any EVM
  // chain"): off chain 1 the core reads the chain's own record, the default
  // EVM record, then the Ethereum address, each a Myotis record operation
  // through main's adapter. A name with no resolver stops at the first:
  // main's adapter says `noResolver` for it.
  test("an address off chain 1 through main's Myotis adapter: the record it used; a name with no resolver read once", async () => {
    const { ethers } = require('ethers');
    const { resolveRecord } = require('../ens/myotis-resolver');
    const abi = ethers.AbiCoder.defaultAbiCoder();
    const UR = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
    const OWNER = '0x' + 'cd'.repeat(20);
    const ur = new ethers.Interface(['function resolve(bytes name, bytes data)']);
    const records = new ethers.Interface([
      'function addr(bytes32) view returns (address)',
      'function addr(bytes32,uint256) view returns (bytes)',
    ]);
    // Each record a name has, by coin type; `null`: the name has no resolver.
    let world = null;
    mockEthCall.mockImplementation(async ({ data }) => {
      const [, call] = ur.decodeFunctionData('resolve', data);
      const read = records.parseTransaction({ data: call });
      const coinType = read.args.length === 2 ? read.args[1] : 60n;
      if (world === null) {
        const error = new ethers.Interface(['error ResolverNotFound(bytes name)']);
        return {
          status: 'revert',
          verified: false,
          blockNumber: 1,
          dataHex: error.encodeErrorResult('ResolverNotFound', [ethers.dnsEncode('nobody.eth')]),
        };
      }
      const set = world[coinType] ?? null;
      const value =
        coinType === 60n
          ? abi.encode(['address'], [set ?? ethers.ZeroAddress])
          : abi.encode(['bytes'], [set ?? '0x']);
      return {
        status: 'ok',
        verified: false,
        blockNumber: 1,
        resultHex: abi.encode(['bytes', 'address'], [value, UR]),
      };
    });
    client = newClient();
    const config = new NamingConfig({ client, sources, log: quietLog });
    registerNamingShell(client, config, {
      hop: async () => ({ status: 500, headers: {}, body: Buffer.alloc(0) }),
    });
    const asked = [];
    registerNamingVerified(client, config, {
      adapters: {
        myotisRecord: async (params) => {
          asked.push(params.coinType);
          return resolveRecord(params);
        },
      },
    });
    await client.start();
    const gen = await config.whenServing();
    const resolve = (name, chainId) =>
      client.requestTo(gen, 'naming.resolve_address', { name, chain_id: chainId, private: false });
    const GNOSIS = 2147483748n;
    const DEFAULT = 2147483648n;

    // Only the Ethereum address set: Gnosis' and the default record empty.
    world = { 60: OWNER };
    let reply = await resolve('eth-only.eth', 100);
    expect(reply.result).toMatchObject({
      success: true,
      address: ethers.getAddress(OWNER),
      record: 'ethereum',
    });
    expect(asked.splice(0)).toEqual([GNOSIS, DEFAULT, 60n]);
    // The default record for EVM chains wins over the Ethereum address.
    world = { [DEFAULT]: OWNER, 60: '0x' + 'ef'.repeat(20) };
    reply = await resolve('default.eth', 100);
    expect(reply.result).toMatchObject({ success: true, record: 'default' });
    expect(reply.result.address.toLowerCase()).toBe(OWNER);
    expect(asked.splice(0)).toEqual([GNOSIS, DEFAULT]);
    // Chain 1: the Ethereum address alone, and no record named.
    world = { 60: OWNER };
    reply = await resolve('eth-only.eth', 1);
    expect(reply.result).toMatchObject({ success: true });
    expect(reply.result).not.toHaveProperty('record');
    expect(asked.splice(0)).toEqual([60n]);
    // No resolver: main's adapter answers noResolver, and the core reads no further.
    world = null;
    reply = await resolve('nobody.eth', 100);
    expect(reply.result).toMatchObject({ success: false, reason: 'NO_ADDRESS' });
    expect(asked.splice(0)).toEqual([GNOSIS]);
    // A resolver with no record of any of the three: all three read.
    world = {};
    reply = await resolve('empty.eth', 100);
    expect(reply.result).toMatchObject({ success: false, reason: 'NO_ADDRESS' });
    expect(asked.splice(0)).toEqual([GNOSIS, DEFAULT, 60n]);
  });

  test('revert data without a byte form is a failure the core takes, not one that ends it', async () => {
    const thrown = [];
    client = newClient();
    const config = new NamingConfig({ client, sources, log: quietLog });
    registerNamingShell(client, config, {
      hop: async () => ({ status: 500, headers: {}, body: Buffer.alloc(0) }),
    });
    registerNamingVerified(client, config, {
      adapters: {
        myotisRecord: async () => {
          // As ethers leaves a node's error: the data under info.error.
          throw Object.assign(new Error('backend unavailable'), {
            info: { error: { code: -32000, data: thrown.shift() } },
          });
        },
      },
    });
    await client.start();
    const gen = await config.whenServing();
    expect(gen).not.toBeNull();
    for (const data of ['0x123', '0X12']) {
      thrown.push(data);
      const err = await client
        .requestTo(gen, 'naming.resolve_content', { name: 'vitalik.eth', private: false })
        .catch((e) => e);
      expect(err.code).toBe('resolution_failed');
      expect(client.serves(gen)).toBe(true);
    }
  });
});

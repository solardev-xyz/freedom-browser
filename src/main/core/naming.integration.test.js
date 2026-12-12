/**
 * Main's naming pieces against the real freedom-cored binary: the
 * configuration, the executors (over a scripted hop) and the resolvers'
 * driver. Skipped unless FREEDOM_CORED_PATH points at a build, e.g.
 *   FREEDOM_CORED_PATH=…/freedom-core/target/debug/freedom-cored npx jest src/main/core
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getAddress, Interface } = require('ethers');
const { CoreClient } = require('./core-client');
const { NamingConfig } = require('./naming-config');
const { registerNamingShell } = require('./naming-shell');
const { registerNamingVerified } = require('./naming-verified');
const { NamingDriver } = require('./naming-driver');
const { KIND_BEGIN, MAX_PAYLOAD } = require('./frame');

jest.mock('../ens-prefetch', () => ({ prefetchGatewayUrl: jest.fn() }));
jest.mock('../ipfs/gateway-transport', () => ({ netGatewayFetch: jest.fn() }));

const binary = process.env.FREEDOM_CORED_PATH;
// A real core resolves on real timers.
jest.setTimeout(20_000);
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {} };

const RPC = ['https://a.rpc.example', 'https://b.rpc.example', 'https://c.rpc.example'];
let endpoints = RPC;

function sources() {
  return {
    ens: {
      getEffectiveRpcEndpoints: () => endpoints,
      getDirectRpcCandidate: () => ({ url: null }),
      resolutionPolicy: () => ({ order: ['quorum'] }),
    },
    tezos: { getRpcEndpoints: () => ['https://t1.tez.example'] },
    registry: { getNetwork: () => ({ quorum: { k: 3, m: 2 } }), getEndpoints: () => [] },
    myotis: { isEnabled: () => false, isReady: () => false },
  };
}

describeIfBinary('naming with the real freedom-cored', () => {
  let root;
  let client;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-naming-'));
    endpoints = RPC;
  });
  afterEach(async () => {
    await client?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A core whose every HTTP exchange `hop` answers. */
  async function start(hop) {
    client = new CoreClient({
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
    const config = new NamingConfig({ client, sources: sources(), log: quietLog });
    registerNamingShell(client, config, { hop });
    registerNamingVerified(client, config, { adapters: {} });
    const driver = new NamingDriver({ client, config, normalize: (n) => n.toLowerCase() });
    await client.start();
    expect(await config.whenReady()).toBe(true);
    return { config, driver };
  }

  const failing = jest.fn(async () => ({
    status: 500,
    headers: {},
    body: Buffer.from('{"error":"down"}'),
  }));

  test("a lookup every endpoint fails throws the core's message, as today's resolvers throw", async () => {
    const { driver } = await start(failing);
    const err = await driver.resolveContent('vitalik.eth').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // Today's message when no endpoint can read the head.
    expect(err.message).toBe('Single-provider anchor fetch failed: could not read the head');
    // Only configured endpoints were dialled, by URL.
    for (const [url] of failing.mock.calls) {
      expect(RPC.some((base) => url.startsWith(base))).toBe(true);
    }
  });

  // The resolvers send every string name and finite chain ID on: the core
  // refuses the invalid ones before any network.
  test('the core refuses invalid names, chain IDs and addresses before any network', async () => {
    const { driver } = await start(failing);
    const dialled = failing.mock.calls.length;
    for (const chainId of [0, -1, 1.5, 2147483648]) {
      await expect(driver.resolveAddress('test.eth', chainId)).rejects.toThrow(
        'Invalid ENS destination chain ID'
      );
    }
    await expect(driver.resolveContent('  ')).rejects.toThrow('ENS name is empty');
    await expect(driver.resolveReverse('0x1234', 1)).resolves.toEqual({
      success: false,
      address: '0x1234',
      reason: 'INVALID_ADDRESS',
      error: 'Invalid address: 0x1234',
    });
    await expect(driver.resolveTezos('not a domain')).resolves.toEqual({
      type: 'not_found',
      reason: 'invalid .tez domain',
      system: 'tezos',
    });
    expect(failing.mock.calls).toHaveLength(dialled);
  });

  test("a Tezos lookup's result comes back in today's shape", async () => {
    const { driver } = await start(failing);
    expect(await driver.resolveTezos('alice.tez')).toEqual({
      type: 'error',
      reason: 'all Tezos RPC providers failed',
      system: 'tezos',
    });
  });

  test('a reset alone restarts the attempt inside the core', async () => {
    let held = null;
    const hop = jest.fn((url, init) => {
      if (!held) {
        return new Promise((resolve, reject) => {
          held = resolve;
          init.signal?.addEventListener('abort', () => reject(init.signal.reason));
        });
      }
      return failing(url, init);
    });
    const { config, driver } = await start(hop);
    const sent = jest.spyOn(client, 'requestTo');
    const lookup = driver.resolveContent('nick.eth').catch((e) => e);
    while (!held) await new Promise(setImmediate);
    const { ens, lifecycle } = config.generations;
    await config.configure({ reset: true });
    // The held exchange fails now: the attempt ends, crossed, and the core
    // restarts it rather than waiting out the quorum's timeout.
    held(await failing());
    // Today's invalidateCachedProvider: a new lifecycle, the same snapshot.
    expect(config.generations.ens).toBe(ens);
    expect(config.generations.lifecycle).toBeGreaterThan(lifecycle);
    expect((await lookup).message).not.toMatch(/configuration changed/);
    expect(
      sent.mock.calls.filter(([, method]) => method === 'naming.resolve_content')
    ).toHaveLength(1);
  });

  test('a configuration change ends the session, and main sends the lookup again', async () => {
    let held = null;
    const hop = jest.fn((url, init) => {
      // The first exchange waits for the change.
      if (!held) {
        return new Promise((resolve, reject) => {
          held = { resolve, reject };
          init.signal?.addEventListener('abort', () => reject(init.signal.reason));
        });
      }
      return failing(url, init);
    });
    const { config, driver } = await start(hop);
    const sent = jest.spyOn(client, 'requestTo');
    const lookup = driver.resolveContent('nick.eth').catch((e) => e);
    while (!held) await new Promise(setImmediate);
    const before = config.generations.ens;
    endpoints = [...RPC.slice(1), 'https://d.rpc.example'];
    await config.configure({ reset: true });
    expect(config.generations.ens).toBeGreaterThan(before);
    const err = await lookup;
    // Sent again with the attempt it used, it ran to today's failure, not to
    // the core's "configuration changed".
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toMatch(/configuration changed/);
    const lookups = sent.mock.calls.filter(([, method]) => method === 'naming.resolve_content');
    expect(lookups.map(([, , params]) => params.attempts_used)).toEqual([undefined, 1]);
    expect(lookups[1][2].deadline_ms).toBeGreaterThan(100_000);
  });

  // cored 0.42.0 (freedom-core #636; design 0004, "Agreement across waves",
  // deviation `cross-wave-agreement`): a first wave that settles with one
  // answer gets a second wave from any endpoint left, and unless that wave
  // verifies alone, both waves' answers are judged together. The user's case
  // (2026-12-08): of the first wave's three endpoints one answered, one
  // refused (HTTP 403) and one failed, so the fourth was never asked and the
  // send screen called the address unverified. These read the core's answer
  // through main's driver, the shape the send screen and navigation get.
  describe('a lone first-wave answer gets its second wave (cross-wave-agreement)', () => {
    const POOL = [...RPC, 'https://d.rpc.example'];
    const ANSWER = `0x${'ab'.repeat(20)}`;
    const OTHER = `0x${'cd'.repeat(20)}`;
    // Content as the vectors' scenarios have it: an IPFS contenthash, and a
    // Swarm one the second wave may answer instead.
    const IPFS = 'e3010170122073a0d88f400948a45b350423e94a7834ce96ef990fdb5da450d49f8bfed52c1f';
    const SWARM = `e40101fa011b20${'ee'.repeat(32)}`;
    // The anchor reads, as freedom-core's naming replay recorded them
    // (vectors/naming-replay.json, `quorum-agree`).
    const RECORDED = {
      eth_blockNumber: '0x1312d00',
      eth_getBlockByNumber: {
        number: '0x1312cf8',
        hash: '0x4be63f085f8ba370ebbda152ea166c706c7456e0a760e43dd99fa20a90bbb878',
        parentHash: '0x8e2113c39b77e776d49c4bec6c88d9e7a7ae874f1ef9ba7126759e97182ad8ed',
        timestamp: '0x1',
        nonce: '0x0000000000000000',
        difficulty: '0x0',
        gasLimit: '0x1',
        gasUsed: '0x0',
        miner: '0x0000000000000000000000000000000000000000',
        extraData: '0x',
        baseFeePerGas: '0x1',
        transactions: [],
      },
    };
    const BLOCK = { number: 0x1312cf8, hash: RECORDED.eth_getBlockByNumber.hash };
    const word = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
    // What `resolve(name, data)` returns for `data`: an address (`addr`'s
    // word) or a contenthash (`contenthash`'s `bytes`, ABI-encoded).
    const addrData = (address) => `0x${word(address)}`;
    const contentData = (hash) => {
      const size = hash.length / 2;
      return `0x${word('20')}${word(size.toString(16))}${hash.padEnd(Math.ceil(size / 32) * 64, '0')}`;
    };
    // `resolve`'s answer, ABI-encoded `(bytes result, address resolver)`.
    const resolved = (data) => {
      const bytes = data.slice(2);
      return `0x${word('40')}${word('2'.repeat(40))}${word((bytes.length / 2).toString(16))}${bytes}`;
    };

    /**
     * The world: the anchor as recorded, and `resolve` by the order in which
     * each endpoint first asked it. The first answers `first`, the second
     * refuses (HTTP 403), the third fails, and the fourth, which only a second
     * wave asks, answers `last`. `asked` lists the endpoints in that order.
     */
    function world(first, last) {
      const asked = [];
      const hop = jest.fn(async (url, init) => {
        const request = JSON.parse(String(init.body));
        const json = (reply) => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply })),
        });
        if (request.method !== 'eth_call') {
          return json(
            RECORDED[request.method] !== undefined
              ? { result: RECORDED[request.method] }
              : { error: { code: -32601, message: 'the method does not exist' } }
          );
        }
        const base = POOL.find((endpoint) => url.startsWith(endpoint));
        if (!asked.includes(base)) asked.push(base);
        switch (asked.indexOf(base)) {
          case 0:
            return json({ result: resolved(first) });
          case 1:
            return { status: 403, headers: {}, body: Buffer.from('{"error":"forbidden"}') };
          case 2:
            return json({ error: { code: -32603, message: 'internal error' } });
          default:
            return json({ result: resolved(last) });
        }
      });
      return { hop, asked };
    }
    const host = (url) => new URL(url).host;
    const sorted = (list) => [...list].sort();

    beforeEach(() => {
      endpoints = POOL;
    });

    test("one more endpoint agrees: the address is verified, the waves' endpoints counted together", async () => {
      const { hop, asked } = world(addrData(ANSWER), addrData(ANSWER));
      const { driver } = await start(hop);
      const result = await driver.resolveAddress('pay.eth', 1);
      // Every endpoint was asked: the second wave reached the one left.
      expect(sorted(asked)).toEqual(sorted(POOL));
      const { trust, ...rest } = result;
      expect(rest).toEqual({ success: true, name: 'pay.eth', system: 'ens', address: getAddress(ANSWER) });
      expect({ ...trust, agreed: sorted(trust.agreed), queried: sorted(trust.queried) }).toEqual({
        level: 'verified',
        system: 'ens',
        block: BLOCK,
        agreed: sorted([asked[0], asked[3]].map(host)),
        dissented: [],
        queried: sorted(POOL.map(host)),
        quorum: { k: 4, m: 2, achieved: true },
      });
    });

    // An address's conflict carries no address and no error, content's no URI.
    test.each([
      [
        'an address',
        (driver) => driver.resolveAddress('pay.eth', 1),
        [addrData(ANSWER), addrData(OTHER)],
        { success: false, name: 'pay.eth', system: 'ens', reason: 'CONFLICT' },
      ],
      [
        'content',
        (driver) => driver.resolveContent('pay.eth'),
        [contentData(IPFS), contentData(SWARM)],
        { type: 'conflict', name: 'pay.eth', system: 'ens' },
      ],
    ])(
      "one more endpoint disagrees on %s: a conflict of both waves' answers, every endpoint dissenting",
      async (_kind, lookup, [first, last], shape) => {
        const { hop, asked } = world(first, last);
        const { driver } = await start(hop);
        const result = await lookup(driver);
        expect(sorted(asked)).toEqual(sorted(POOL));
        const { trust, groups, ...rest } = result;
        expect(rest).toEqual(shape);
        expect({
          ...trust,
          dissented: sorted(trust.dissented),
          queried: sorted(trust.queried),
        }).toEqual({
          level: 'conflict',
          system: 'ens',
          block: BLOCK,
          agreed: [],
          dissented: sorted(POOL.map(host)),
          queried: sorted(POOL.map(host)),
          quorum: { k: 4, m: 2, achieved: false },
        });
        // One group per answer: the first wave's and the second's.
        expect(sorted(groups.map((group) => JSON.stringify(group)))).toEqual(
          sorted([
            { resolvedData: first, urls: [host(asked[0])] },
            { resolvedData: last, urls: [host(asked[3])] },
          ].map((group) => JSON.stringify(group)))
        );
      }
    );
  });

  // cored 0.43.0 (freedom-core #643; design 0004, "Reverse on any EVM chain",
  // deviation `evm-reverse`): off chain 1 an address's primary name is the
  // first of its chain's reverse, its default reverse (ENSIP-19) and its
  // Ethereum one that names someone, every one read on Ethereum, and shown
  // once the address lookup for the chain gives this address. The success
  // names the reverse it used (`record`), which main's driver hands on as it
  // is: the send screen's note reads it. Chain 1's answer has none.
  describe('a primary name off chain 1 names the reverse it came from (evm-reverse)', () => {
    const ADDRESS = `0x${'ab'.repeat(20)}`;
    const RESOLVER = `0x${'22'.repeat(20)}`;
    const REVERSE_RESOLVER = `0x${'33'.repeat(20)}`;
    const GNOSIS = 100;
    const DEFAULT_COIN = 0x80000000n;
    const ETH_COIN = 60n;
    const chainCoin = (chainId) => DEFAULT_COIN + BigInt(chainId);
    // The anchor reads, as freedom-core's naming replay recorded them.
    const RECORDED = {
      eth_blockNumber: '0x1312d00',
      eth_getBlockByNumber: {
        number: '0x1312cf8',
        hash: '0x4be63f085f8ba370ebbda152ea166c706c7456e0a760e43dd99fa20a90bbb878',
        parentHash: '0x8e2113c39b77e776d49c4bec6c88d9e7a7ae874f1ef9ba7126759e97182ad8ed',
        timestamp: '0x1',
        nonce: '0x0000000000000000',
        difficulty: '0x0',
        gasLimit: '0x1',
        gasUsed: '0x0',
        miner: '0x0000000000000000000000000000000000000000',
        extraData: '0x',
        baseFeePerGas: '0x1',
        transactions: [],
      },
    };
    // The Universal Resolver's two calls, and the resolver's records inside
    // `resolve`.
    const UR = new Interface([
      'function reverse(bytes lookupAddress, uint256 coinType) view returns (string, address, address)',
      'function resolve(bytes name, bytes data) view returns (bytes, address)',
    ]);
    const RECORDS = new Interface([
      'function addr(bytes32 node) view returns (address)',
      'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
    ]);
    // `ResolverNotFound(bytes)`: no reverse resolver for the reverse name,
    // as the vectors script a chain without one (Gnosis among them).
    const NO_RESOLVER = {
      code: 3,
      message: 'execution reverted',
      data: '0x77209fe8000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000',
    };

    /**
     * Every endpoint answers alike: `reverses` maps a coin type to the name
     * its reverse verifies (none: no resolver), and `addresses` a coin type
     * to the name's address record (none: empty). `asked` lists each
     * reverse's coin type in the order the core first read it.
     */
    function world({ reverses, addresses }) {
      const asked = [];
      const hop = jest.fn(async (_url, init) => {
        const request = JSON.parse(String(init.body));
        const json = (reply) => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply })),
        });
        if (request.method !== 'eth_call') {
          return json(
            RECORDED[request.method] !== undefined
              ? { result: RECORDED[request.method] }
              : { error: { code: -32601, message: 'the method does not exist' } }
          );
        }
        const call = UR.parseTransaction({ data: request.params[0].data });
        if (call.name === 'reverse') {
          const coin = call.args[1];
          if (!asked.includes(coin)) asked.push(coin);
          const name = reverses.get(coin);
          if (!name) return json({ error: NO_RESOLVER });
          return json({
            result: UR.encodeFunctionResult('reverse', [name, RESOLVER, REVERSE_RESOLVER]),
          });
        }
        const record = RECORDS.parseTransaction({ data: call.args[1] });
        const coin = record.args.length > 1 ? record.args[1] : ETH_COIN;
        const address = addresses.get(coin);
        const data =
          record.args.length > 1
            ? RECORDS.encodeFunctionResult('addr(bytes32,uint256)', [address || '0x'])
            : RECORDS.encodeFunctionResult('addr(bytes32)', [address || ZERO]);
        return json({ result: UR.encodeFunctionResult('resolve', [data, RESOLVER]) });
      });
      return { hop, asked };
    }
    const ZERO = `0x${'00'.repeat(20)}`;

    test.each([
      [
        'its chain',
        'chain',
        { reverses: new Map([[chainCoin(GNOSIS), 'pay.eth']]), addresses: new Map([[chainCoin(GNOSIS), ADDRESS]]) },
        [chainCoin(GNOSIS)],
      ],
      [
        'the default',
        'default',
        { reverses: new Map([[DEFAULT_COIN, 'pay.eth']]), addresses: new Map([[DEFAULT_COIN, ADDRESS]]) },
        [chainCoin(GNOSIS), DEFAULT_COIN],
      ],
      [
        'the Ethereum',
        'ethereum',
        { reverses: new Map([[ETH_COIN, 'pay.eth']]), addresses: new Map([[ETH_COIN, ADDRESS]]) },
        [chainCoin(GNOSIS), DEFAULT_COIN, ETH_COIN],
      ],
    ])('a name set by %s reverse, on Gnosis: a success whose record is %s', async (_kind, record, records, reads) => {
      const { hop, asked } = world(records);
      const { driver } = await start(hop);
      const result = await driver.resolveReverse(ADDRESS, GNOSIS);
      expect(asked).toEqual(reads);
      const { trust, ...rest } = result;
      // `record` comes before `trust`, as the core sends it.
      expect(Object.keys(result)).toEqual(['success', 'address', 'name', 'system', 'record', 'trust']);
      expect(rest).toEqual({ success: true, address: ADDRESS, name: 'pay.eth', system: 'ens', record });
      expect(trust).toMatchObject({ level: 'verified', system: 'ens', quorum: { achieved: true } });
    });

    test("chain 1's primary name carries no record", async () => {
      const { hop, asked } = world({
        reverses: new Map([[ETH_COIN, 'pay.eth']]),
        addresses: new Map([[ETH_COIN, ADDRESS]]),
      });
      const { driver } = await start(hop);
      const result = await driver.resolveReverse(ADDRESS, 1);
      expect(asked).toEqual([ETH_COIN]);
      expect(result).toMatchObject({ success: true, address: ADDRESS, name: 'pay.eth', system: 'ens' });
      expect(Object.hasOwn(result, 'record')).toBe(false);
    });
  });

  test('an invalidation reaches the core and answers whether it evicted', async () => {
    const { driver } = await start(failing);
    expect(await driver.invalidateContent('vitalik.eth')).toBe(false);
    await expect(driver.invalidateTezos('alice.tez')).resolves.toBeUndefined();
  });

  // freedom-core #665 (cored 0.44.0): each RPC entry names the provider it
  // reaches, and a snapshot that names one for some entries and not the
  // others is refused, since one left out would count as a provider of its
  // own. naming-config.js names one for every entry.
  test("main's snapshot, two URLs at one provider among it, is one the core takes; a mix it refuses", async () => {
    endpoints = [RPC[0], `${RPC[0]}/`, ...RPC.slice(1)];
    const { config } = await start(failing);
    const sent = jest.spyOn(client, 'requestTo');
    await config.configure();
    const configure = sent.mock.calls.find(([, method]) => method === 'naming.configure');
    const [gen, , params, context] = configure;
    expect(params.rpc.map((e) => e.provider)).toEqual([0, 0, 1, 2]);
    // Taken: the core answered it.
    await expect(sent.mock.results[sent.mock.calls.indexOf(configure)].value).resolves.toBeTruthy();

    const mixed = {
      ...params,
      rpc: params.rpc.map((e, i) => (i === 1 ? { endpoint: e.endpoint } : e)),
    };
    await expect(client.requestTo(gen, 'naming.configure', mixed, context)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
  });

  test("replies over one frame reach the core in fragments, and each one's credit comes back", async () => {
    const { driver } = await start(failing);
    const gen = client.current;
    const dialled = failing.mock.calls.length;
    // Every shell.rpc reply padded past one frame: the core reads only its
    // status and body.
    const rpc = client.handlers.get('shell.rpc');
    client.handle('shell.rpc', async (params, context) => ({
      ...(await rpc(params, context)),
      pad: 'p'.repeat(MAX_PAYLOAD),
    }));
    let begins = 0;
    const write = gen.child.stdin.write.bind(gen.child.stdin);
    gen.child.stdin.write = (chunk, ...rest) => {
      if (Buffer.isBuffer(chunk) && chunk[4] === KIND_BEGIN && chunk.length < 64) begins += 1;
      return write(chunk, ...rest);
    };
    const credits = jest.spyOn(client, 'onCredit');
    const err = await driver.resolveContent('vitalik.eth').catch((e) => e);
    // Each answer reached the core whole: today's failure, as for small ones.
    expect(err.message).toBe('Single-provider anchor fetch failed: could not read the head');
    expect(begins).toBeGreaterThan(0);
    expect(begins).toBe(failing.mock.calls.length - dialled);
    // The core consumed each and returned the credit; nothing waits.
    while (credits.mock.calls.length < begins) await new Promise(setImmediate);
    expect(gen.credit).toBe(true);
    expect(gen.bulk).toEqual([]);
    expect(client.pool.held).toBe(0);
    expect(client.serves(gen)).toBe(true);
  });
});

const http = require('http');

const mockGetEndpoints = jest.fn();
jest.mock('../networks/network-registry', () => ({
  getEndpoints: (...args) => mockGetEndpoints(...args),
  getNetwork: (chainId) =>
    Number(chainId) === 100 ? { chainId: 100, name: 'Gnosis', nativeSymbol: 'xDAI' } : null,
  getAllNetworks: () => ({}),
  invalidate: jest.fn(),
  // No stored key; a redactor that can't list them fails closed (rpc-errors.js).
  withoutApiKeys: (text) => String(text),
}));

const log = require('../logger');
const { getProvider, clearProviderCache, testProvider } = require('./provider-manager');

describe('getProvider', () => {
  afterEach(() => {
    mockGetEndpoints.mockReset();
    clearProviderCache();
  });

  test('is null, and logged, when the chain has no configured endpoints', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetEndpoints.mockReturnValue([]);
    expect(getProvider(100)).toBeNull();
    expect(error.mock.calls.flat().join(' ')).toMatch(/No RPC endpoints/);
    error.mockRestore();
  });

  test('is cached per chain and invalidated with the provider cache', () => {
    mockGetEndpoints.mockReturnValue(['http://127.0.0.1:1']);
    expect(getProvider(100)).toBe(getProvider(100));
    const first = getProvider(100);
    clearProviderCache(100);
    expect(getProvider(100)).not.toBe(first);
  });
});

// A keyed provider's URL carries the user's API key in its path (#1040).
// Built at runtime, so no key-shaped literal sits in the source.
const KEY = ['rpc', 'key', 'sentinel', process.pid.toString(36)].join('-');

/**
 * An endpoint that answers HTTP `status` and quotes the URL it was asked
 * at in its body, after `healthy` good answers.
 */
function startFailingServer({ status = 403, healthy = 0 } = {}) {
  let answered = 0;
  const hits = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const { id, method } = JSON.parse(body);
        hits.push(method);
        if (answered < healthy) {
          answered += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x10' }));
          return;
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `refused http://${req.headers.host}${req.url}` }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, origin, hits });
    });
  });
}

describe("main's providers throw no RPC URL (#1040)", () => {
  const servers = [];
  let warn;

  beforeEach(() => {
    warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    warn.mockRestore();
    await Promise.all(
      servers.splice(0).map((s) => {
        s.closeAllConnections();
        return new Promise((r) => s.close(r));
      })
    );
    mockGetEndpoints.mockReset();
    clearProviderCache();
  });

  async function keyedPool(...shape) {
    const urls = [];
    for (const entry of shape) {
      const { server, origin, hits } = await startFailingServer(entry);
      servers.push(server);
      urls.push({ url: entry.keyed ? `${origin}/v2/${KEY}` : `${origin}/public`, hits });
    }
    mockGetEndpoints.mockReturnValue(urls.map(({ url }) => url));
    return urls;
  }

  function expectNoUrl(text, urls) {
    expect(text).not.toContain(KEY);
    for (const { url } of urls) {
      expect(text).not.toContain(url);
      expect(text).not.toContain(new URL(url).pathname);
    }
  }

  test("wallet:test-provider's FallbackProvider fails without the URL", async () => {
    // A first good answer syncs the FallbackProvider; ethers then quotes the
    // next failure (`invalid numeric value`, value = the provider's error).
    const urls = await keyedPool({ keyed: true, healthy: 1 });
    await expect(testProvider(100)).resolves.toEqual({ success: true, blockNumber: 16 });
    // Past ethers' 250 ms cache of a block number.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const failed = await testProvider(100);
    expect(urls[0].hits.length).toBeGreaterThan(1);
    expect(failed).toEqual({
      success: false,
      error: 'No RPC endpoint for Gnosis answered',
      code: 'RPC_UNAVAILABLE',
    });
    expectNoUrl(JSON.stringify(failed), urls);
  });

  test('wallet:test-provider, with no endpoint answering from the start', async () => {
    const urls = await keyedPool({ keyed: true });
    const failed = await testProvider(100);
    expect(failed).toMatchObject({ success: false, code: 'RPC_UNAVAILABLE' });
    expectNoUrl(JSON.stringify(failed), urls);
  });

  test("main's log keeps the failure, its URLs cut to their origin", async () => {
    const urls = await keyedPool({ keyed: true });
    await testProvider(100);

    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('RPC request failed (chain 100, eth_blockNumber)');
    expect(logged).toContain('403');
    expect(logged).toContain(`${new URL(urls[0].url).origin}/[path redacted]`);
    expectNoUrl(logged, urls);
  });
});

/**
 * Private windows' instances against the real freedom-ipfsd (freedom-core
 * design 0007, "Private windows"), serving the loopback fixture
 * (`test/helpers/ipfs-fixture.js`) only. Skipped unless FREEDOM_IPFSD_PATH
 * points at a build, e.g.
 *   FREEDOM_IPFSD_PATH=freedom-ipfsd-bin/linux-x64/freedom-ipfsd npx jest src/main/ipfs/freedom-ipfsd-private
 *
 * What the backend contract suite can't see from the handler:
 * - each partition's instance in the one ephemeral process, under its own
 *   ID;
 * - a ninth partition's start against the service's own room count, which
 *   holds an evicted instance until its teardown is proven: the start waits
 *   for it rather than meeting `busy`;
 * - the process exits once its last instance has stopped, and comes back
 *   on the next private load;
 * - a process spawned under `socks5` (design 0007, step 8, B2; design
 *   0010: `--network`, which `hello` reports back), whose start the service
 *   takes only with delegated routing, and with no proxy listening, a load
 *   that fails closed: nothing reaches the router directly;
 * - a change of policy (design 0010): the old process exits, and the next
 *   load spawns one under the new policy.
 */

const net = require('net');
const { PrivateInstances, MAX_INSTANCES } = require('./freedom-ipfsd-private');
const { IpfsNetwork } = require('./ipfs-network');
const { confinementLog } = require('./ipfsd-client');
const { PINNED_IPFSD_VERSION } = require('./ipfsd-pin');
const { IpfsContent, startIpfsFixture } = require('../../../test/helpers/ipfs-fixture');

const binary = process.env.FREEDOM_IPFSD_PATH;
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

describeIfBinary('private instances on the real freedom-ipfsd', () => {
  let content;
  let fixture;
  let file;
  let instances;
  let starts;

  beforeAll(async () => {
    content = new IpfsContent();
    file = content.file(Buffer.from('private content\n'));
    fixture = await startIpfsFixture(content);
  });

  afterAll(async () => {
    await fixture?.close();
  });

  beforeEach(() => {
    starts = [];
    instances = new PrivateInstances({ command: binary, log: quietLog, shellVersion: 'jest' });
    // The fixture is the only router, in delegated-only routing: nothing
    // leaves the loopback interface.
    const { client } = instances;
    const startInstance = client.startInstance.bind(client);
    client.startInstance = (gen, params, options) => {
      starts.push(params.instance);
      return startInstance(
        gen,
        {
          ...params,
          routing: { ...params.routing, mode: 'delegated', delegated_routers: [fixture.router] },
        },
        options
      );
    };
  });

  afterEach(async () => {
    await instances.stop();
  });

  /** One load on `lease`. */
  async function load(lease) {
    const res = await lease.request({
      path: `/ipfs/${file.cid}`,
      method: 'GET',
      headers: new Headers(),
      headersTimeoutMs: 30_000,
    });
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer()).toString();
  }

  test('each partition gets an instance of its own in one process; the ninth evicts, after its teardown', async () => {
    const leases = [];
    for (let i = 0; i < MAX_INSTANCES; i++) {
      const lease = instances.lease(`private-${i}`);
      leases.push(lease);
      expect(await load(lease)).toBe('private content\n');
    }
    expect(starts).toEqual(['e-1', 'e-2', 'e-3', 'e-4', 'e-5', 'e-6', 'e-7', 'e-8']);
    const pid = instances.client.current.child.pid;

    expect(() => instances.lease('private-ninth')).toThrow(
      'Too many private windows are loading IPFS content'
    );
    leases[0].release();
    const ninth = instances.lease('private-ninth');
    // The service still counts e-1 until its teardown is proven: the start
    // waits for it.
    expect(await load(ninth)).toBe('private content\n');
    expect(starts.at(-1)).toBe('e-9');
    expect(instances.client.current.child.pid).toBe(pid);

    ninth.release();
    for (const lease of leases.slice(1)) lease.release();
  }, 60_000);

  test('the process exits after its last instance, and comes back for the next private load', async () => {
    const lease = instances.lease('private-a');
    expect(await load(lease)).toBe('private content\n');
    lease.release();
    const child = instances.client.current.child;
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));

    instances.close('private-a');
    expect(await exited).toBe(0);

    const next = instances.lease('private-b');
    expect(await load(next)).toBe('private content\n');
    expect(instances.client.current.child.pid).not.toBe(child.pid);
    expect(starts).toEqual(['e-1', 'e-1']);
    next.release();
  }, 60_000);

  test("hello reports the process's policy and its confinement", async () => {
    const lease = instances.lease('private-a');
    expect(await load(lease)).toBe('private content\n');
    const { hello } = instances.client;
    expect(hello.network).toEqual({ mode: 'direct' });
    expect(hello.confinement.mechanism).toMatch(/^[a-z0-9+-]+$/);
    for (const property of ['files', 'exec', 'ipc', 'network']) {
      expect(['enforced', 'partial', 'unavailable', 'blocked', 'none']).toContain(
        hello.confinement[property]
      );
    }
    // What the OS gave it, for the run's log. On Windows from freedom-ipfsd
    // 0.6.0 that is the restricted token with its job (design 0010, D4), or
    // the job alone where its broker served on step 1 (T12).
    console.log(
      `freedom-ipfsd ephemeral confinement on ${process.platform}: ${JSON.stringify(confinementLog(hello.confinement))}`
    );
    if (process.platform === 'win32' && hello.service_version === PINNED_IPFSD_VERSION) {
      expect(['restricted-token+job', 'job']).toContain(hello.confinement.mechanism);
    }
    lease.release();
  }, 60_000);

  test('a change of policy: the old process exits, and the next load spawns one under the new', async () => {
    await instances.stop();
    const setting = { routes: false };
    const port = await new Promise((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = server.address();
        server.close(() => resolve(free));
      });
    });
    const tor = {
      getIpfsSocksEndpoint: () => ({ endpoint: { ip: '127.0.0.1', port }, refused: null }),
      onIpfsSocksEndpointChange: () => () => {},
    };
    const network = new IpfsNetwork({ routesThroughTor: () => setting.routes, tor });
    instances = new PrivateInstances({
      command: binary,
      log: quietLog,
      shellVersion: 'jest',
      network,
    });
    const { client } = instances;
    const startInstance = client.startInstance.bind(client);
    client.startInstance = (gen, params, options) =>
      startInstance(
        gen,
        {
          ...params,
          routing: { ...params.routing, mode: 'delegated', delegated_routers: [fixture.router] },
        },
        options
      );
    const lease = instances.lease('private-a');
    expect(await load(lease)).toBe('private content\n');
    const old = client.current.child;
    const exited = new Promise((resolve) => old.once('exit', (code) => resolve(code)));

    setting.routes = true;
    network.changed();
    expect(await exited).toBe(0);
    lease.release();

    const seen = fixture.requests.length;
    const next = instances.lease('private-a');
    const res = await next.request({
      path: `/ipfs/${file.cid}`,
      method: 'GET',
      headers: new Headers(),
      headersTimeoutMs: 30_000,
    });
    expect(client.current.child.pid).not.toBe(old.pid);
    expect(client.hello.network).toEqual({ mode: 'socks5', ip: '127.0.0.1', port });
    // No proxy listens: it fails closed, and nothing reaches the router.
    expect([502, 504]).toContain(res.status);
    await res.arrayBuffer();
    expect(fixture.requests.slice(seen)).toEqual([]);
    next.release();
  }, 60_000);

  test('under socks5 the service takes the start, and with no proxy a load fails closed', async () => {
    await instances.stop();
    // A loopback port nothing listens on: Tor's endpoint, down.
    const port = await new Promise((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = server.address();
        server.close(() => resolve(free));
      });
    });
    const tor = {
      getIpfsSocksEndpoint: () => ({ endpoint: { ip: '127.0.0.1', port }, refused: null }),
      onIpfsSocksEndpointChange: () => () => {},
    };
    instances = new PrivateInstances({
      command: binary,
      log: quietLog,
      shellVersion: 'jest',
      network: new IpfsNetwork({ routesThroughTor: () => true, tor }),
    });
    // As sent, but with the fixture as the only router, routing untouched.
    const sentStarts = [];
    const { client } = instances;
    const startInstance = client.startInstance.bind(client);
    client.startInstance = (gen, params, options) => {
      sentStarts.push(params);
      return startInstance(
        gen,
        { ...params, routing: { ...params.routing, delegated_routers: [fixture.router] } },
        options
      );
    };
    const seen = fixture.requests.length;
    const lease = instances.lease('private-tor');
    const res = await lease.request({
      path: `/ipfs/${file.cid}`,
      method: 'GET',
      headers: new Headers(),
      headersTimeoutMs: 30_000,
    });
    // The process was spawned under socks5 and reported it; the service took
    // the start, which carries no policy, with delegated routing.
    expect(client.args).toContain(`socks5:127.0.0.1:${port}`);
    expect(client.network).toEqual({ mode: 'socks5', ip: '127.0.0.1', port });
    expect(sentStarts).toHaveLength(1);
    expect('network' in sentStarts[0]).toBe(false);
    expect(sentStarts[0].routing.mode).toBe('delegated');
    // Its load failed closed, and nothing reached the router directly.
    expect([502, 504]).toContain(res.status);
    await res.arrayBuffer();
    expect(fixture.requests.slice(seen)).toEqual([]);
    lease.release();
  }, 60_000);
});

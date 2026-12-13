/* global jest */

/**
 * The backend the IPFS backend contract suite
 * (`src/main/ipfs/ipfs-backend.contract.test.js`, freedom-core design 0007,
 * "Tests first") runs against: the freedom-ipfsd service binary
 * (`npm run ipfsd:download`, or FREEDOM_IPFSD_PATH), driven by the
 * production `ipfs-manager.js` and `FreedomIpfsdNode`, a real child process
 * on its own temporary data and lock directories; and a private partition's
 * own instance in the ephemeral process (`PrivateInstances`, step 7).
 *
 * It serves the suite's local fixture (`ipfs-fixture.js`) and nothing else:
 * its delegated routers are the fixture's, in delegated-only routing, so no
 * request leaves the loopback interface. `loadIpfsdBackend` returns:
 *
 * - `manager`: the loaded `ipfs-manager.js`, whose `ipfsBackend()`,
 *   `startIpfs()`, `stopIpfs()` and `getNativeDiagnostics()` the suite
 *   drives;
 * - `handleRequest`: `ipfs-protocol.js`'s, in the same module registry, with
 *   the core's planner stood in for by `fake-dweb-core.js`. It must reach
 *   `ipfsBackend()` through `manager.ipfsBackend` as it is when called, so
 *   the suite can record the handler's captures and releases;
 * - `startConfig()`: the configuration the running node was started with,
 *   in the parity table's terms;
 * - `crash()`: ends the running backend as a fault would, and `settle()`
 *   waits for the manager's cleanup of it;
 * - `pins(partition)`: how many leases hold the partition's instance, once
 *   leases exist (null before), and `closeDwebSession(partition)`, the
 *   handler's backstop;
 * - `exitText`: the message an open body errors with when the backend ends;
 * - `starts`: every `ipfs.start`'s params as production sent them, and
 *   `nodes`, every node the manager made, the cache-only ones (#30)
 *   included;
 * - `readAheadBytes`: how far the backend may read ahead of a paused
 *   consumer (deviation `read-ahead`).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('./main-process-test-utils');
const { createFakeDwebDriver } = require('./fake-dweb-core');

const SRC = path.join(__dirname, '..', '..', 'src', 'main');
const MIB = 1024 * 1024;

/** The parity table's configuration ("Parity": today's values). Since #700
 * the node asks two delegated routers, in parallel (`DELEGATED_ROUTERS` in
 * freedom-ipfsd-node.js). */
const TODAY_CONFIG = {
  routing: 'auto',
  delegatedRouters: ['https://delegated-ipfs.dev/routing/v1', 'https://cid.contact/routing/v1'],
  dhtQueryTimeoutS: 3,
  dhtMaxProviders: 32,
  maxConcurrentRequests: 8,
  requestQueueTimeoutMs: 15_000,
  maxCacheBytes: 256 * MIB,
};

/** The service's routing modes, in `startConfig()`'s terms. */
const routingModeName = (mode) => String(mode).replace('_', '-');

/** `body`, pulled on demand, its end, error or cancel held until `fresh()`
 * has resolved. */
function afterFreshStats(body, fresh) {
  const reader = body.getReader();
  return new ReadableStream(
    {
      async pull(controller) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          await fresh();
          controller.error(err);
          return;
        }
        if (!chunk.done) {
          controller.enqueue(chunk.value);
          return;
        }
        await fresh();
        controller.close();
      },
      async cancel(reason) {
        await reader.cancel(reason);
        await fresh();
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * freedom-ipfsd behind `ipfs-manager.js`. Only the start is shimmed:
 * `ipfs.start`'s params are recorded as production sends them, then sent
 * with the fixture's routers (`routers`: the router, then its pool, so every
 * provider is a configured target) in delegated-only routing. A cache-only
 * node's offline start (#30) is sent as it is. The process is the real
 * binary, on a data directory and a lock directory of its own.
 *
 * The suite reads the gateway counters synchronously
 * (`getNativeDiagnostics()`), and the service's come in `ipfs.stats`
 * replies, a round trip behind. So they are asked for back to back while
 * the suite runs, and each request's end waits for one asked after it: a
 * read is never older than the suite's last wait, or its last request's end.
 */
async function loadIpfsdBackend({ router, routers = [router] }) {
  const clientPath = path.join(SRC, 'ipfs', 'ipfsd-client.js');
  const nodePath = path.join(SRC, 'ipfs', 'freedom-ipfsd-node.js');
  const privatePath = path.join(SRC, 'ipfs', 'freedom-ipfsd-private.js');
  const binary = jest.requireActual(clientPath).getIpfsdBinaryPath();
  if (!fs.existsSync(binary)) {
    throw new Error(
      'The IPFS contract suite needs freedom-ipfsd: run npm run ipfsd:download, or set FREEDOM_IPFSD_PATH'
    );
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-ipfsd-contract-'));
  const dataDir = path.join(root, 'ipfs-data');
  const lockDir = path.join(root, 'locks');
  const nodes = [];
  const privates = [];
  const starts = [];
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

  const managerPath = path.join(SRC, 'ipfs-manager.js');
  // A backend loaded before this one in the same process left its manager
  // registered as ipfs-manager.js (below), and a registration outlives
  // resetModules: this one loads production's own.
  jest.dontMock(managerPath);
  const { mod: manager } = loadMainModule(managerPath, {
    app: { isPackaged: false, getVersion: () => '0.0.0-contract', getPath: () => root },
    extraMocks: {
      [clientPath]: () => {
        const actual = jest.requireActual(clientPath);
        class ShimmedClient extends actual.IpfsdClient {
          startInstance(gen, params, options) {
            starts.push(params);
            if (params.routing.mode === 'offline') {
              return super.startInstance(gen, params, options);
            }
            return super.startInstance(
              gen,
              {
                ...params,
                routing: { ...params.routing, mode: 'delegated', delegated_routers: routers },
              },
              options
            );
          }
        }
        return { ...actual, IpfsdClient: ShimmedClient };
      },
      // Every node the manager makes, so a test can end its process as a
      // fault would. A request's end (its rejection, its bodiless head, its
      // body's end, error or cancel) reaches the suite only once a stats
      // reply asked for after it has come: what the suite then reads
      // counts what the service had counted by the end.
      [nodePath]: () => {
        const actual = jest.requireActual(nodePath);
        class RecordedNode extends actual.FreedomIpfsdNode {
          constructor(options) {
            super(options);
            nodes.push(this);
          }

          async freshStats() {
            await this.statsFlight;
            await this.refreshStats();
          }

          request(pair, init) {
            return super.request(pair, init).then(
              async (res) => {
                if (!res.body) {
                  await this.freshStats();
                  return res;
                }
                return new Response(
                  afterFreshStats(res.body, () => this.freshStats()),
                  {
                    status: res.status,
                    statusText: res.statusText,
                    headers: res.headers,
                  }
                );
              },
              async (err) => {
                await this.freshStats();
                throw err;
              }
            );
          }
        }
        return { ...actual, FreedomIpfsdNode: RecordedNode };
      },
      // The private windows' instances the manager makes, for their pins.
      [privatePath]: () => {
        const actual = jest.requireActual(privatePath);
        class RecordedPrivates extends actual.PrivateInstances {
          constructor(options) {
            super(options);
            privates.push(this);
          }
        }
        return { ...actual, PrivateInstances: RecordedPrivates };
      },
      [path.join(SRC, 'service-locks.js')]: () => ({ getLockDir: () => lockDir }),
      [path.join(SRC, 'logger.js')]: () => log,
      [path.join(SRC, 'service-registry.js')]: () => ({
        MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', DISABLED: 'disabled', NONE: 'none' },
        updateService: jest.fn(),
        setStatusMessage: jest.fn(),
        setErrorState: jest.fn(),
        clearErrorState: jest.fn(),
        clearService: jest.fn(),
      }),
      [path.join(SRC, 'profile-resolver.js')]: () => ({ getActiveProfile: () => null }),
      [path.join(SRC, 'profile-paths.js')]: () => ({
        getIpfsDataDir: () => dataDir,
        // The grant check's roots (design 0010): this profile's userData
        // directory is the temporary root, and the other components sit
        // beside the data directory in it.
        getProfileUserDataDir: () => root,
        getComponentDataDirs: () => ({
          identity: path.join(root, 'identity'),
          ipfs: dataDir,
          tor: path.join(root, 'tor-data'),
          radicleHome: null,
        }),
        // No override as written (`C:name` on Windows would be refused).
        getDataDirOverrides: () => ({}),
      }),
      [path.join(SRC, 'core', 'naming.js')]: () => ({
        namingDriver: () => createFakeDwebDriver(),
      }),
    },
  });
  // The handler reaches the manager's export as it is when called.
  jest.doMock(managerPath, () => ({
    ...manager,
    ipfsBackend: (options) => manager.ipfsBackend(options),
  }));
  const { handleRequest } = require(path.join(SRC, 'ipfs', 'ipfs-protocol.js'));
  const { closeDwebSession } = require(path.join(SRC, 'dweb', 'fetch-admission.js'));

  // Stats, back to back, from whichever node is the manager's now.
  let closed = false;
  const polling = (async () => {
    while (!closed) {
      await nodes.at(-1)?.refreshStats();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();

  // A node still going through a restart, or still stopping.
  const unsettled = (node) => ['starting', 'restarting', 'stopping'].includes(node.state);

  return {
    name: 'ipfsd',
    manager,
    handleRequest,
    log,
    closeDwebSession,
    // A private partition's leases, on the manager's instances now.
    pins: (partition) => privates.at(-1)?.pins(partition) ?? 0,
    // Deviation `read-ahead`: the 128 KiB credit window of a stream.
    readAheadBytes: 128 * 1024,
    // Deviation `exit-text`.
    exitText: 'freedom-ipfs service exited',
    starts,
    nodes,
    startConfig() {
      // The profile's instance: a private one is in memory, and a
      // cache-only one (#30) offline.
      const start = starts.findLast(
        (params) => params.store.kind === 'disk' && params.routing.mode !== 'offline'
      );
      return {
        routing: routingModeName(start.routing.mode),
        delegatedRouters: start.routing.delegated_routers,
        dhtQueryTimeoutS: start.routing.dht_query_timeout_s,
        dhtMaxProviders: start.routing.dht_max_providers,
        maxConcurrentRequests: start.gateway.max_concurrent_requests,
        requestQueueTimeoutMs: start.gateway.request_queue_timeout_ms,
        maxCacheBytes: start.store.max_bytes,
      };
    },
    // The running process killed, as a crash would end it.
    crash() {
      process.kill(nodes.at(-1).client.current.child.pid, 'SIGKILL');
    },
    // The manager's node restarts itself after a crash: wait until it is
    // running again, or gave up, and every earlier node has stopped.
    async settle() {
      const deadline = Date.now() + 20_000;
      while (nodes.some(unsettled) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async close() {
      await manager.stopIpfs();
      await Promise.all(nodes.map((node) => node.stop()));
      closed = true;
      await polling;
      // Windows may hold the cache's files a moment after the process exits.
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

module.exports = {
  TODAY_CONFIG,
  loadIpfsdBackend,
};

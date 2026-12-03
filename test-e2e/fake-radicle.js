// Main's real Radicle manager on the freedom-radicled path, for the harness
// suite's seeding and signing tests (page-radicle-seed.spec.js,
// radicle-private-seed.spec.js, page-radicle-sign.spec.js). The harness runs
// no Radicle node: main's own radicled-node.js runs, with its real client
// and the service backend in radicle-embedded.js, over an in-process fake
// freedom-radicled (test/helpers/fake-radicled.js, the Jest suites' fake),
// and a stand-in for the core's vault, unlocked, which seals the node key
// to each process. So the node's generation holds a vault key, not a
// throwaway one, and COB writes are admitted. Nothing here needs the
// binary.
//
// The fake service seeds as the real one does: a clone (`rad.clone` with
// progress) writes the repository's seeding policy as it starts, and
// `rad.unseed` removes it; `list_seeded_repos` lists the policies. A clone
// runs until a test finishes it: `finishClone(electronApp)`. Each COB write
// (`rad.write`) is recorded and answered. The default repository's
// background clone (`rad.clone` without progress, at each start) fails, as
// the harness has no network, and writes no policy. The harness registers no
// `radapi:` handler, so a test that opens the repository viewer registers
// main's real one on the sessions it uses: `serveRadapi(electronApp,
// partition)`.

const path = require('path');

const repoRoot = path.resolve(__dirname, '..');

/** The node's identity on the fake service. */
const IDENTITY = Object.freeze({ did: 'did:key:z6MkE2e', nid: 'z6MkE2e', alias: 'e2e' });

/** Main's Radicle manager, started on the fake freedom-radicled. */
const startFakeRadicle = (electronApp) =>
  electronApp.evaluate(
    async (_electron, { root, identity }) => {
      const load = process.mainModule.require;
      const nodeModule = load(`${root}/src/main/radicle/radicled-node`);
      const { fakeRadicled, startResult } = load(`${root}/test/helpers/fake-radicled`);
      // clones: the RIDs of the clones with progress the service took, in
      // order; seeded: its seeding policies; unseeded: each `rad.unseed`'s
      // RID; writes: each `rad.write`, `{ op, args }`; runs: the clones
      // still running, oldest first.
      const state = { clones: [], unseeded: [], seeded: [], writes: [], runs: [] };

      const reads = {
        list_seeded_repos: () => state.seeded.map((rid) => ({ rid })),
        seeders: () => ({ seeding: 2 }),
        status: () => ({ connectedPeers: 1 }),
        node_info: () => ({
          connected_peers: 1,
          repos_total: state.seeded.length,
          repos_error: null,
        }),
        identity: () => ({ ...identity }),
      };

      /** One clone with progress, as the service runs it: claimed, its
       * policy written, `connecting` queued; it answers once settled. */
      function runClone(message, child) {
        const { rid } = message.params;
        const token = child.claim(message.id);
        // Main's cancel came first: answered `cancelled`, nothing started.
        if (!token) return;
        state.clones.push(rid);
        if (!state.seeded.includes(rid)) state.seeded.push(rid);
        const hub = child.progress(message.id);
        hub.push({
          phase: 'connecting',
          nid: 'z6MkPeer',
          addr: 'seed.e2e:8776',
          index: 1,
          total: 1,
        });
        const run = { rid, settled: null };
        run.settle = (terminal, result) => {
          if (run.settled) return run.settled;
          state.runs = state.runs.filter((r) => r !== run);
          hub.push({ phase: terminal });
          run.settled = hub.flush().then(() => child.result(message.id, result));
          return run.settled;
        };
        // Main's cancel past the start stops it: `{ cancelled: true }`.
        token.onCancel = () => void run.settle('cancelled', { cancelled: true });
        state.runs.push(run);
      }

      const service = fakeRadicled({
        identity: (message, child) =>
          child.result(message.id, {
            did: identity.did,
            nid: identity.nid,
            ephemeral: Boolean(message.params?.ephemeral),
          }),
        start: (message, child) =>
          child.result(
            message.id,
            startResult(message, { did: identity.did, nid: identity.nid, alias: identity.alias })
          ),
        connect_seeds: (message, child) =>
          child.result(message.id, { connected: 0, target: 0, targetReached: true }),
        clone: (message, child) => {
          if (message.params?.progress) return runClone(message, child);
          child.error(message.id, 'failed', 'no seed is reachable from the harness');
        },
        unseed: (message, child) => {
          const { rid } = message.params;
          state.unseeded.push(rid);
          const had = state.seeded.includes(rid);
          state.seeded = state.seeded.filter((r) => r !== rid);
          child.result(message.id, { unseeded: had });
        },
        read: (message, child) => {
          const { op } = message.params;
          const answer = Object.hasOwn(reads, op) ? reads[op] : null;
          if (!answer) return child.error(message.id, 'not_found', 'not found');
          child.readReply(message.id, JSON.stringify(answer(message.params.args ?? {})));
        },
        write: (message, child) => {
          const { op, args } = message.params;
          state.writes.push({ op, args });
          const result = { id: 'c'.repeat(40) };
          if (op === 'edit_issue_state') result.state = args.state;
          child.result(message.id, result);
        },
      });

      // The core's vault, unlocked: it seals the node key to each process.
      const keys = {
        status: async () => ({ exists: true, unlocked: true, epoch: null, fingerprint: null }),
        seal: async () => ({
          enc: Buffer.alloc(32, 0xa5).toString('base64'),
          ciphertext: Buffer.alloc(48, 0x5a).toString('base64'),
        }),
        switchHome: async () => ({ status: 'installed' }),
        onVaultEvent: () => () => {},
      };

      const RadicledNode = nodeModule.RadicledNode;
      // The manager reads the class at each start.
      class E2ERadicledNode extends RadicledNode {
        static isAvailable() {
          return true;
        }

        constructor(options) {
          super({
            ...options,
            command: 'freedom-radicled',
            spawn: service.spawn,
            keys,
            removeStaleSocket: async () => false,
          });
        }
      }
      nodeModule.RadicledNode = E2ERadicledNode;
      globalThis.__fakeRadicle = { state, service, nodeModule, RadicledNode };
      // The node starts only once the core has reported its startup
      // recovery (core/node-identity-guard.js), as at launch: a test that
      // starts it before the app is up waits for that report first.
      const guard = load(`${root}/src/main/core/node-identity-guard`);
      const deadline = Date.now() + 30_000;
      while (guard.nodeBlockReason('radicle') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return load(`${root}/src/main/radicle-manager`).startRadicle();
    },
    { root: repoRoot, identity: IDENTITY }
  );

const stopFakeRadicle = (electronApp) =>
  electronApp.evaluate(async (_electron, root) => {
    const fake = globalThis.__fakeRadicle;
    if (!fake) return;
    await Promise.all(fake.state.runs.slice().map((run) => run.settle('done', { ok: true })));
    try {
      await process.mainModule.require(`${root}/src/main/radicle-manager`).stopRadicle();
    } finally {
      fake.nodeModule.RadicledNode = fake.RadicledNode;
      globalThis.__fakeRadicle = null;
    }
  }, repoRoot);

/** What the fake service took: the clones with progress, each unseed, and
 * the seeding policies it holds. */
const radicleState = (electronApp) =>
  electronApp.evaluate(() => {
    const { clones, unseeded, seeded } = globalThis.__fakeRadicle.state;
    return { clones: clones.slice(), unseeded: unseeded.slice(), seeded: seeded.slice() };
  });

/** The COB writes the fake service took: each `rad.write`'s `{ op, args }`. */
const signedWrites = (electronApp) =>
  electronApp.evaluate(() => structuredClone(globalThis.__fakeRadicle.state.writes));

/** Finishes the oldest clone still running: its `done`, then `{ ok: true }`. */
const finishClone = (electronApp) =>
  electronApp.evaluate(async () => {
    const run = globalThis.__fakeRadicle.state.runs[0];
    if (!run) throw new Error('no clone is running on the fake freedom-radicled');
    await run.settle('done', { ok: true });
  });

/** Main's real `radapi:` handler, over the fake service, on the default
 * session or on a private window's (its `partition`). */
const serveRadapi = (electronApp, partition = null) =>
  electronApp.evaluate(
    ({ session }, args) => {
      const target = args.partition
        ? session.fromPartition(args.partition)
        : session.defaultSession;
      if (target.protocol.isProtocolHandled('radapi')) return;
      process.mainModule
        .require(`${args.root}/src/main/radicle-api-protocol`)
        .registerRadicleApiProtocol(target, { privatePartition: args.partition });
    },
    { root: repoRoot, partition }
  );

module.exports = {
  startFakeRadicle,
  stopFakeRadicle,
  radicleState,
  signedWrites,
  finishClone,
  serveRadapi,
};

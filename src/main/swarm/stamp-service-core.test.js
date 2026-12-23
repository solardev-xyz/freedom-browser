/**
 * `swarm:get-stamps` (stamp-service.js; freedom-core design 0015, "Methods
 * main calls": `swarm.stamps`, "Main's own node methods' params"; the SWM-6
 * to SWM-9 plan's PR 8.3; the core is the only Swarm backend): one
 * `swarm.stamps` through main's own calls (core/swarm-own-calls.js, the
 * test's here), no raw `/stamps` read of main's, each batch normalized to
 * the Freedom batch model. Against the pinned core's `vectors/swarm.json`
 * (FREEDOM_CORE_SWARM_VECTORS), the core's recorded answer normalizes as
 * the reference's batches do.
 * publish-service-core.integration.test.js plays the handler against the
 * real core.
 */

const ipcHandlers = {};
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
}));
jest.mock('electron-log', () => ({ info: jest.fn(), error: jest.fn() }));
jest.mock('../service-registry', () => ({ getAntApiUrl: () => 'http://127.0.0.1:1633' }));
// Main's own raw read of the node's /stamps: never asked, the core reads it.
const mockRawStamps = jest.fn();
jest.mock('./ant-storage-api', () => ({ getStamps: (...args) => mockRawStamps(...args) }));
const mockCalls = { stamps: jest.fn() };
jest.mock('../core/swarm-own-calls', () => ({ swarmOwnCalls: () => mockCalls }));

const { readPlain } = require('../core/swarm-typed');
const { swarmVectors } = require('../../../test/helpers/swarm-vectors');
const { normalizeBatch, normalizeCoreBatch, registerSwarmIpc } = require('./stamp-service');

registerSwarmIpc();

const invoke = (channel, ...args) => ipcHandlers[channel]({}, ...args);

// Round 37: the list Storage reads goes to the setup service as it answers
// (list-observer.js), a failed read as failed.
test('the list Storage reads is forwarded to the setup service, as it answers', async () => {
  const observer = require('./list-observer');
  const seen = [];
  observer.setListObserver({ begin: () => 'token', record: (token, stamps) => seen.push([token, stamps]), recordBatch: () => {} });
  try {
    const batches = [coreBatch()];
    mockCalls.stamps.mockResolvedValueOnce(batches);
    await invoke('swarm:get-stamps');
    mockCalls.stamps.mockRejectedValueOnce(new Error('down'));
    await invoke('swarm:get-stamps');
    expect(seen).toEqual([['token', batches], ['token', null]]);
  } finally {
    observer.setListObserver(null);
  }
});
const VECTORS = swarmVectors('swarm.json');
const testIfVectors = VECTORS ? test : test.skip;

/** A batch as the core's `swarm.stamps` answers it. */
const coreBatch = (overrides = {}) => ({
  batchID: 'a1'.repeat(32),
  utilization: 0,
  usable: true,
  label: 'freedom',
  depth: 22,
  amount: '100000000000',
  bucketDepth: 16,
  blockNumber: 1000,
  immutableFlag: true,
  usage: 0,
  usageText: '0%',
  size: 7070000000,
  remainingSize: 7070000000,
  theoreticalSize: 17179869184,
  duration: 2000,
  exists: true,
  batchTTL: 2000,
  ...overrides,
});

beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  expect(mockRawStamps).not.toHaveBeenCalled();
});

test('swarm:get-stamps is one swarm.stamps, each batch the Freedom batch model, its expiry counted from now', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    mockCalls.stamps.mockResolvedValueOnce([
      coreBatch(),
      coreBatch({
        batchID: 'c3'.repeat(32),
        usable: false,
        duration: 10,
        batchTTL: 10,
        propagating: true,
        relay: 'wss://relay.example/chunks/stream',
        stampedChunks: 28,
        fundedBy: 'https://storage.example',
      }),
      coreBatch({
        batchID: 'b2'.repeat(32),
        immutableFlag: false,
        // Its fullest bucket full: 2^(22 - 16) chunks.
        utilization: 64,
        usage: 1,
        remainingSize: 0,
        exists: false,
        stampedChunks: 0,
        fundedBy: null,
      }),
    ]);
    const answer = await invoke('swarm:get-stamps');
    expect(mockCalls.stamps).toHaveBeenCalledWith();
    expect(answer).toEqual({
      success: true,
      stamps: [
        {
          batchId: 'a1'.repeat(32),
          depth: 22,
          usable: true,
          pending: false,
          propagating: false,
          expired: false,
          isMutable: false,
          sizeBytes: 7730000000,
          remainingBytes: 7730000000,
          usagePercent: 0,
          ttlSeconds: 2000,
          ttlKnown: true,
          expiresApprox: new Date(now + 2000 * 1000).toISOString(),
          relay: null,
          fullness: 0,
          full: false,
          publishable: true,
          takesNewStamps: true,
          stampedChunks: null,
          fundedBy: null,
        },
        {
          batchId: 'c3'.repeat(32),
          depth: 22,
          usable: false,
          pending: true,
          propagating: true,
          expired: false,
          isMutable: false,
          sizeBytes: 7730000000,
          remainingBytes: 7730000000,
          usagePercent: 0,
          ttlSeconds: 10,
          ttlKnown: true,
          expiresApprox: new Date(now + 10 * 1000).toISOString(),
          // Its checked host only (round 21, #1571).
          relay: 'relay.example',
          fullness: 0,
          full: false,
          publishable: false,
          takesNewStamps: false,
          stampedChunks: 28,
          fundedBy: 'https://storage.example',
        },
        {
          batchId: 'b2'.repeat(32),
          depth: 22,
          usable: true,
          pending: false,
          propagating: false,
          expired: false,
          isMutable: true,
          sizeBytes: 7730000000,
          remainingBytes: 0,
          usagePercent: 100,
          ttlSeconds: 2000,
          ttlKnown: true,
          expiresApprox: new Date(now + 2000 * 1000).toISOString(),
          relay: null,
          fullness: 1,
          full: true,
          publishable: false,
          takesNewStamps: false,
          stampedChunks: 0,
          fundedBy: null,
        },
      ],
    });
  } finally {
    clock.mockRestore();
  }
});

test("pending is read from the batch's own exists, propagating and batchTTL, as from the node's raw /stamps", () => {
  const pending = (overrides) =>
    normalizeCoreBatch(coreBatch({ usable: false, ...overrides })).pending;
  expect(pending({})).toBe(true);
  expect(pending({ propagating: false })).toBe(false);
  expect(pending({ exists: false })).toBe(false);
  expect(pending({ batchTTL: 0 })).toBe(false);
  expect(normalizeCoreBatch(coreBatch({ duration: 0, batchTTL: 0 })).expiresApprox).toBeNull();
});

test("expired is read from the batch's own exists and batchTTL; fundedBy is the core's origin, else null", () => {
  const expired = (overrides) =>
    normalizeCoreBatch(coreBatch({ usable: false, ...overrides })).expired;
  expect(expired({ batchTTL: 0 })).toBe(true);
  expect(expired({ exists: false })).toBe(true);
  expect(expired({ batchTTL: 0, propagating: true })).toBe(false);
  expect(expired({})).toBe(false);
  expect(normalizeCoreBatch(coreBatch({ batchTTL: 0 })).expired).toBe(false);
  expect(normalizeCoreBatch(coreBatch({ fundedBy: 'https://storage.example' })).fundedBy).toBe(
    'https://storage.example'
  );
  for (const fundedBy of [undefined, null, 7]) {
    expect(normalizeCoreBatch(coreBatch({ fundedBy })).fundedBy).toBeNull();
  }
});

test("the core's error, or an answer that isn't a list, fails the handler", async () => {
  mockCalls.stamps.mockRejectedValueOnce(
    Object.assign(new Error('Internal Server Error: {"code":500,"message":"stamps failed"}'), {
      status: 500,
    })
  );
  expect(await invoke('swarm:get-stamps')).toEqual({
    success: false,
    error: 'Internal Server Error: {"code":500,"message":"stamps failed"}',
  });
  mockCalls.stamps.mockResolvedValueOnce({ batchID: 'a1'.repeat(32) });
  expect(await invoke('swarm:get-stamps')).toEqual({
    success: false,
    error: "The core's swarm.stamps answer is not a list",
  });
});

/**
 * The node's raw `/stamps` entries in a case's world: its `stamps`, or, for
 * a case that scripts the reply's text (what `JSON.stringify` can't write:
 * `-0`, `1e3`, escapes, repeated keys), that text as `JSON.parse` reads it.
 */
/**
 * The site that added a batch with swarm_addBatch, as the core reads it for
 * a batch's `fundedBy` (#1445's `findStorageBatchOrigin`): the case's live
 * grant records first, in the file's order, then its parked claims; a
 * record's batches are its storage grant's, else its own (`record?.storage
 * ?.batches || record?.batches`). Null when nothing claims the batch. The
 * key is bee-js's batch id, 64 lowercase hex digits.
 */
function fundedByOf(world, batchId) {
  const claimant = (records) =>
    Object.entries(records || {}).find(([, record]) => {
      const batches = record?.storage?.batches || record?.batches;
      return Boolean(batches) && typeof batches === 'object' && Object.hasOwn(batches, batchId);
    })?.[0];
  return claimant(world.grants) ?? claimant(world.parked) ?? null;
}

function nodeStamps(node) {
  if (node.stamps) return node.stamps.stamps;
  const rule = node.rules.find((r) => r.match.method === 'GET' && r.match.path === '/stamps');
  return JSON.parse(rule.reply.body).stamps;
}

testIfVectors(
  "the core's recorded swarm.stamps answers normalize as the reference's batches and raw /stamps do",
  () => {
    const cases = VECTORS.shell.filter((c) => c.method === 'swarm.stamps' && !c.steps[0].params.id);
    const listed = cases.filter((c) => c.steps[0].reference.result?.length);
    expect(listed.length).toBeGreaterThan(0);
    const now = Date.parse('2026-11-28T12:00:00.000Z');
    for (const c of listed) {
      const [step] = c.steps;
      const raw = nodeStamps(c.world.node);
      const answered = readPlain(step.answer.result_typed);
      const fromCore = answered.map((batch) => normalizeCoreBatch(batch, now));
      // The vectors' reference batches, with the node's own entries, each
      // funded by the site whose claim holds it (#1445's main half, still
      // to land in the reference, reads it from the same records).
      const fromReference = step.reference.result.map((batch, i) => ({
        ...normalizeBatch(batch, raw[i]),
        expiresApprox:
          batch.duration > 0 ? new Date(now + batch.duration * 1000).toISOString() : null,
        fundedBy: fundedByOf(c.world, batch.batchID),
      }));
      expect({ id: c.id, stamps: fromCore }).toEqual({ id: c.id, stamps: fromReference });
    }
  }
);

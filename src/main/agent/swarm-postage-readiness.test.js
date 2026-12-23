'use strict';
// The reads (`postage`) are the test's: the core's own are swarm-agent-core.test.js's
// and swarm-node-reads.test.js's, and the agent's integration suite's.
jest.mock('../service-registry', () => ({ getAntApiUrl: () => 'http://localhost:1633' }));
const { SwarmPostageReadiness } = require('./swarm-postage-readiness');
const ID = 'a'.repeat(64);

function fixture() {
  const local = { usable: true, remainingBytes: 1000 };
  const global = { start: 0, batchTTL: 3600 };
  const chain = { block: 100 };
  const postage = { stamp: jest.fn(async () => local), globalBatch: jest.fn(async () => global), chainState: jest.fn(async () => chain) };
  return { local, global, chain, readiness: new SwarmPostageReadiness({ postage }) };
}

test('Ant start=0 requires advancing blocks after a confirmed chain read despite usable=true', async () => {
  const { readiness, chain } = fixture();
  expect(await readiness.inspect(ID, 10)).toEqual({ ready: false, firstConfirmedBlock: 100, blocksRemaining: 10 });
  expect(await readiness.inspect(ID, 10, 100)).toMatchObject({ ready: false });
  chain.block = 110;
  expect(await readiness.inspect(ID, 10, 100)).toMatchObject({ ready: true });
});

test('uses a genuine creation block and refuses expired or insufficient postage', async () => {
  const { readiness, global, local } = fixture();
  global.start = 80;
  expect(await readiness.inspect(ID, 10)).toMatchObject({ ready: true });
  global.batchTTL = 0;
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ permanent: true, code: 'POSTAGE_SELECTION_UNUSABLE' });
  global.batchTTL = 3600;
  local.remainingBytes = 1;
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ code: 'POSTAGE_CAPACITY_INSUFFICIENT' });
});

// Rounds 32 and 33: the chain batch read after a failed price read: TTL -1
// on a batch the node's own read calls usable is no confirmed countdown,
// never an expiry, whatever the chain's `value` (the remaining balance plus
// the total outpayment); -1 on one it doesn't call usable, and 0, stay
// expired.
test('a chain batch with TTL -1 is expired only when the node no longer calls it usable; 0 is expired', async () => {
  const { readiness, global, local } = fixture();
  global.start = 80;
  global.batchTTL = -1;
  // A positive value with nothing left: the outpayment alone.
  global.value = '24000000000';
  expect(await readiness.inspect(ID, 10)).toMatchObject({ ready: true });
  local.usable = false;
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ permanent: true, code: 'POSTAGE_SELECTION_UNUSABLE' });
  local.usable = true;
  global.batchTTL = 0;
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ permanent: true, code: 'POSTAGE_SELECTION_UNUSABLE' });
  // Round 34: -1 on a batch the node calls neither usable nor expired (still
  // propagating): indeterminate, waited on, never expired; its own word
  // that it expired is expired.
  global.batchTTL = -1;
  Object.assign(local, { usable: false, expired: false, propagating: true });
  expect(await readiness.inspect(ID, 10)).toMatchObject({ ready: false });
  local.expired = true;
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ permanent: true, code: 'POSTAGE_SELECTION_UNUSABLE' });
});

// Round 35: the same through the real adapter (corePostage), the core's raw
// entry mapped by the shared predicates: a propagating batch with Ant's -1
// waits; one drained (present, unusable, not propagating, TTL 0) is expired.
test('through the core adapter, -1 on a propagating batch waits and a drained one is expired', async () => {
  let raw;
  let readiness;
  jest.isolateModules(() => {
    jest.doMock('./swarm-agent-core', () => ({ agentSwarmCore: () => ({ getStamp: async () => raw }) }));
    jest.doMock('./swarm-node-reads', () => ({ getGlobalBatch: async () => ({ start: 80, batchTTL: -1 }), getChainState: async () => ({ block: 100 }) }));
    const { SwarmPostageReadiness: Real } = require('./swarm-postage-readiness');
    readiness = new Real();
  });
  raw = { usable: false, propagating: true, exists: true, amount: '100000000000', batchTTL: -1, duration: 1, remainingSize: 1000 };
  expect(await readiness.inspect(ID, 10)).toMatchObject({ ready: false });
  raw = { usable: false, propagating: false, exists: true, amount: '100000000000', batchTTL: 0, duration: 0, remainingSize: 1000 };
  await expect(readiness.inspect(ID, 10)).rejects.toMatchObject({ permanent: true, code: 'POSTAGE_SELECTION_UNUSABLE' });
  // Usable with Ant's -1 (a failed price read): no confirmed countdown, ready.
  raw = { usable: true, propagating: false, exists: true, amount: '100000000000', batchTTL: -1, duration: 1, remainingSize: 1000 };
  expect(await readiness.inspect(ID, 10)).toMatchObject({ ready: true });
});

test('retains a just-purchased batch rather than choosing a different batch', async () => {
  const selectBestBatch = jest.fn();
  const readiness = new SwarmPostageReadiness({ postage: { selectBestBatch }, operationStore: { listRecent: () => [{ service: 'ant', request: { method: 'POST', path: '/stamps/100/20?label=site' }, response: { status: 201, body: JSON.stringify({ batchID: ID }) }, updatedAt: Date.now() }] } });
  expect(await readiness.select('owner', 10)).toBe(ID);
  expect(selectBestBatch).not.toHaveBeenCalled();
});

describe('approval card preview (#741 G)', () => {
  const { estimateChunks } = require('./swarm-postage-readiness');
  function previewFixture(local) {
    const postage = { stamp: jest.fn(async () => local), selectBestBatch: jest.fn(async () => ID) };
    return { postage, selectBestBatch: postage.selectBestBatch, readiness: new SwarmPostageReadiness({ postage }) };
  }

  test('reports the batch the upload will use, its time left and the estimated share of its prepaid storage', async () => {
    const { readiness, selectBestBatch } = previewFixture({ usable: true, amount: '24000000000',
      ttlSeconds: 30 * 86_400, remainingBytes: 1_000_000 });
    const preview = await readiness.preview('owner', 10_000, { files: 2 });
    expect(selectBestBatch).toHaveBeenCalledWith(10_000);
    // 3 data chunks + 1 intermediate + 2 manifest chunks.
    expect(preview).toEqual({ status: 'ready', batchId: ID, usable: true, ttlSeconds: 30 * 86_400, estimatedChunks: 6,
      estimatedCostPlur: String(24_000_000_000n * 6n), remainingBytes: 1_000_000, expiry: 'ok' });
  });

  test('warns when the batch is close to expiry, and marks an expired one', async () => {
    for (const [seconds, expiry] of [[6 * 86_400, 'soon'], [3_600, 'critical'], [0, 'expired'], [8 * 86_400, 'ok']]) {
      const { readiness } = previewFixture({ usable: true, amount: '1', ttlSeconds: seconds });
      expect(await readiness.preview('owner', 1)).toMatchObject({ ttlSeconds: seconds, expiry });
    }
  });

  // Codex round 31: a countdown the node doesn't confirm (the core's own
  // batch: a failed price read's raw -1 with its duration clamped to 1, or
  // the ten-year placeholder) is no time and no warning, through the real
  // core read.
  test('a batch with no confirmed countdown previews as unknown, never as expiring or as ten years', async () => {
    jest.resetModules();
    const failedPrice = { batchID: ID, usable: true, amount: '24000000000', exists: true, batchTTL: -1, duration: 1, remainingSize: 1_000_000 };
    const placeholder = { batchID: ID, usable: true, amount: '0', exists: true, batchTTL: 315_360_000, duration: 315_360_000, remainingSize: 1_000_000 };
    for (const batch of [failedPrice, placeholder]) {
      jest.doMock('./swarm-agent-core', () => ({ agentSwarmCore: () => ({ getStamp: async () => batch, selectBestBatch: async () => ID }) }));
      const { SwarmPostageReadiness: Fresh } = require('./swarm-postage-readiness');
      const preview = await new Fresh().preview('owner', 1);
      expect(preview).toMatchObject({ status: 'ready', ttlSeconds: 0, expiry: 'unknown' });
      // The placeholder's zero balance prices nothing: no "≈ 0 xBZZ" (round 32);
      // the failed price read's balance still does.
      if (batch === placeholder) expect(preview).not.toHaveProperty('estimatedCostPlur');
      else expect(preview.estimatedCostPlur).toBe(String(24_000_000_000n * 2n));
      jest.resetModules();
    }
    jest.dontMock('./swarm-agent-core');
  });

  test('says when no usable batch exists, never buys one, and omits a cost it cannot compute', async () => {
    const empty = previewFixture({});
    empty.selectBestBatch.mockResolvedValue(null);
    expect(await empty.readiness.preview('owner', 1)).toEqual({ status: 'none' });
    expect(empty.postage.stamp).not.toHaveBeenCalled();
    const { readiness } = previewFixture({ usable: false, ttlSeconds: 86_400 * 10 });
    const preview = await readiness.preview('owner', 1);
    expect(preview).toMatchObject({ status: 'ready', usable: false });
    expect(preview).not.toHaveProperty('estimatedCostPlur');
  });

  test('chunk estimate grows with encryption (64 references per chunk instead of 128)', () => {
    expect(estimateChunks(0)).toBe(2);
    expect(estimateChunks(4096 * 128)).toBe(128 + 1 + 1);
    expect(estimateChunks(4096 * 128, { encrypted: true })).toBe(128 + 2 + 1 + 1);
    expect(estimateChunks(4096, { files: 5 })).toBe(1 + 5);
  });
});

describe('a batch bought through swarm_storage (Codex on #1565)', () => {
  test('publishing uses the batch this conversation just bought, over the general choice', async () => {
    const { SwarmPostageReadiness } = require('./swarm-postage-readiness');
    const bought = 'b'.repeat(64);
    const readiness = new SwarmPostageReadiness({
      postage: { selectBestBatch: jest.fn(async () => 'a'.repeat(64)) },
      recentPurchase: (ownerId) => (ownerId === 'conversation_one' ? bought : null),
    });
    await expect(readiness.select('conversation_one', 1000)).resolves.toBe(bought);
    await expect(readiness.select('conversation_two', 1000)).resolves.toBe('a'.repeat(64));
  });
});

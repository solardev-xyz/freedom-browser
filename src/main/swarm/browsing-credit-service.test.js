jest.mock('electron', () => ({ ipcMain: { handle: jest.fn() }, app: { getPath: jest.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createBrowsingCreditService,
  createSpendStore,
  recordSettlements,
  spendWithin,
  formatPlur,
  BUCKET_MS,
  DAY_MS,
  WEEK_MS,
  SAMPLE_MS,
  MAX_SAMPLE_GAP_MS,
  BALANCE_MAX_AGE_MS,
} = require('./browsing-credit-service');

const XBZZ = 10n ** 16n;
const plur = (xbzz) => (BigInt(Math.round(xbzz * 1e6)) * XBZZ / 1_000_000n).toString();
const CHEQUEBOOK = '0x' + 'ab'.repeat(20);
const T0 = Date.UTC(2026, 9, 1, 12, 0, 0);

function memoryStore() {
  const data = {};
  return { get: (k) => data[k] || null, set: jest.fn((k, v) => { data[k] = v; }), data };
}

describe('recordSettlements', () => {
  test('the first reading is a baseline, not spend', () => {
    const { ledger } = recordSettlements(null, [{ peer: 'aa', sent: plur(0.5) }], T0);
    expect(ledger.since).toBe(T0);
    expect(ledger.peers).toEqual({ aa: [plur(0.5), T0] });
    expect(spendWithin(ledger, WEEK_MS, T0)).toBe(0n);
  });

  test('growth per peer is spend, bucketed by hour', () => {
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }], T0);
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '150' }, { peer: 'bb', sent: '30' }], T0 + 60_000));
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '170' }, { peer: 'bb', sent: '45' }], T0 + 120_000));
    // aa: +50 +20; bb: first seen at 30 (a baseline), then +15.
    expect(ledger.buckets).toEqual([[Math.floor(T0 / BUCKET_MS) * BUCKET_MS, '85']]);
    expect(spendWithin(ledger, DAY_MS, T0 + 120_000)).toBe(85n);
  });

  test('a peer first seen after the baseline counts nothing for its lifetime total', () => {
    // /settlements lists only connected peers: one paid last month that
    // reconnects later shows its whole cumulative figure, which has no date.
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }], T0);
    let changed;
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }, { peer: 'bb', sent: plur(2) }], T0 + 10 * 60_000));
    expect(changed).toBe(true);
    expect(ledger.peers.bb).toEqual([plur(2), T0 + 10 * 60_000]);
    expect(spendWithin(ledger, WEEK_MS, T0 + 10 * 60_000)).toBe(0n);
    ({ ledger } = recordSettlements(ledger, [{ peer: 'bb', sent: (BigInt(plur(2)) + 7n).toString() }], T0 + 20 * 60_000));
    expect(spendWithin(ledger, DAY_MS, T0 + 20 * 60_000)).toBe(7n);
  });

  test('peers unseen for longer than the kept history are dropped, and come back as a baseline', () => {
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }, { peer: 'bb', sent: '50' }], T0);
    let changed;
    // aa stays listed (its last-seen refreshes at most daily); bb goes away.
    for (let d = 1; d <= 7; d += 1) {
      ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + d * DAY_MS));
    }
    expect(Object.keys(ledger.peers).sort()).toEqual(['aa', 'bb']);
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + 8 * DAY_MS));
    expect(changed).toBe(true);
    expect(Object.keys(ledger.peers)).toEqual(['aa']);
    // Sampled continuously (lastAt one interval back): bb is a baseline
    // because it was dropped, not because of a gap.
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }, { peer: 'bb', sent: '80' }], T0 + 9 * DAY_MS, T0 + 9 * DAY_MS - SAMPLE_MS));
    expect(spendWithin(ledger, WEEK_MS, T0 + 9 * DAY_MS)).toBe(0n);
  });

  test('an unchanged figure does not rewrite the ledger until its last-seen is a day old', () => {
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }], T0);
    let changed;
    ({ changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + DAY_MS - 1));
    expect(changed).toBe(false);
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + DAY_MS));
    expect(changed).toBe(true);
    expect(ledger.peers.aa).toEqual(['100', T0 + DAY_MS]);
  });

  test('reads the older bare-string peer shape', () => {
    const old = { since: T0, peers: { aa: '100' }, buckets: [] };
    let { ledger, changed } = recordSettlements(old, [{ peer: 'aa', sent: '130' }], T0 + 1000, T0);
    expect(changed).toBe(true);
    expect(ledger.peers.aa).toEqual(['130', T0 + 1000]);
    expect(spendWithin(ledger, DAY_MS, T0 + 1000)).toBe(30n);
    // With no time for the previous reading at all, the growth is undated.
    ({ ledger } = recordSettlements(old, [{ peer: 'aa', sent: '130' }], T0 + 1000));
    expect(ledger.peers.aa).toEqual(['130', T0 + 1000]);
    expect(spendWithin(ledger, DAY_MS, T0 + 1000)).toBe(0n);
  });

  test('a peer that drops out and comes back with the same figure adds nothing', () => {
    // /settlements lists the peers the node knows now, so totalSent can fall
    // and rise again without any new cheque.
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }, { peer: 'bb', sent: '50' }], T0);
    let changed;
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + 1000));
    expect(changed).toBe(false);
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }, { peer: 'BB', sent: '50' }], T0 + 2000));
    expect(spendWithin(ledger, WEEK_MS, T0 + 2000)).toBe(0n);
  });

  test('a lower figure never counts as negative spend', () => {
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }], T0);
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '40' }], T0 + 1000));
    expect(ledger.peers.aa[0]).toBe('100');
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '130' }], T0 + 2000));
    expect(spendWithin(ledger, DAY_MS, T0 + 2000)).toBe(30n);
  });

  test('day and week windows, and old buckets are dropped', () => {
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '0' }], T0);
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '10' }], T0));
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '30' }], T0 + 3 * DAY_MS, T0 + 3 * DAY_MS - SAMPLE_MS));
    const at = T0 + 3 * DAY_MS + 1000;
    expect(spendWithin(ledger, DAY_MS, at)).toBe(20n);
    expect(spendWithin(ledger, WEEK_MS, at)).toBe(30n);

    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '31' }], T0 + 9 * DAY_MS, T0 + 9 * DAY_MS - SAMPLE_MS));
    // The day-0 bucket is past the kept 8 days; day 3's is inside the week.
    expect(ledger.buckets.map(([, v]) => v)).toEqual(['20', '1']);
    expect(spendWithin(ledger, WEEK_MS, T0 + 9 * DAY_MS)).toBe(21n);
    expect(spendWithin(ledger, DAY_MS, T0 + 9 * DAY_MS)).toBe(1n);
  });

  test('growth across a gap in the sampling is a baseline, not spend in this hour', () => {
    // A reused node that kept paying peers for days while Freedom was closed.
    let { ledger } = recordSettlements(null, [{ peer: 'aa', sent: '100' }], T0);
    expect(ledger.sampled).toBe(T0);
    const back = T0 + 5 * DAY_MS;
    let changed;
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: plur(3) }], back));
    expect(changed).toBe(true);
    expect(ledger.peers.aa).toEqual([plur(3), back]);
    expect(ledger.buckets).toEqual([]);
    expect(spendWithin(ledger, WEEK_MS, back)).toBe(0n);
    // Sampling again from there dates the growth as usual.
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: (BigInt(plur(3)) + 9n).toString() }], back + SAMPLE_MS));
    expect(spendWithin(ledger, DAY_MS, back + SAMPLE_MS)).toBe(9n);
    // The edge: a reading exactly MAX_SAMPLE_GAP_MS later still counts; one past it does not.
    const edge = back + SAMPLE_MS + MAX_SAMPLE_GAP_MS;
    let next;
    ({ ledger: next } = recordSettlements(ledger, [{ peer: 'aa', sent: (BigInt(plur(3)) + 10n).toString() }], edge));
    expect(spendWithin(next, DAY_MS, edge)).toBe(10n);
    ({ ledger: next } = recordSettlements(ledger, [{ peer: 'aa', sent: (BigInt(plur(3)) + 10n).toString() }], edge + 1));
    expect(spendWithin(next, DAY_MS, edge + 1)).toBe(9n);
  });

  test('a last-seen in the future (clock stepped back) is clamped to now', () => {
    const future = T0 + WEEK_MS;
    const old = { since: T0, sampled: T0, peers: { aa: ['100', future], bb: ['50', future] }, buckets: [] };
    let { ledger, changed } = recordSettlements(old, [{ peer: 'aa', sent: '100' }], T0);
    expect(changed).toBe(true);
    expect(ledger.peers).toEqual({ aa: ['100', T0], bb: ['50', T0] });
    // aa then gets its daily refresh, and bb is pruned on the normal clock.
    ({ ledger, changed } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + DAY_MS));
    expect(changed).toBe(true);
    expect(ledger.peers.aa).toEqual(['100', T0 + DAY_MS]);
    for (let d = 2; d <= 8; d += 1) {
      ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '100' }], T0 + d * DAY_MS));
    }
    expect(Object.keys(ledger.peers)).toEqual(['aa']);
  });

  test('a saved sampled time in the future dates nothing, and is rewritten to now', () => {
    // Saved with the clock two days ahead; the clock is then corrected and
    // Freedom stays closed a day while a reused node pays aa 1 xBZZ.
    const old = { since: T0, sampled: T0 + 2 * DAY_MS, peers: { aa: ['100', T0] }, buckets: [] };
    const at = T0 + DAY_MS;
    const grown = (BigInt(plur(1)) + 100n).toString();
    let { ledger, changed } = recordSettlements(old, [{ peer: 'aa', sent: grown }], at);
    expect(changed).toBe(true);
    expect(ledger.peers.aa).toEqual([grown, at]);
    expect(ledger.buckets).toEqual([]);
    expect(spendWithin(ledger, DAY_MS, at)).toBe(0n);
    // Unchanged figures still rewrite the future `sampled` so it isn't kept.
    ({ ledger, changed } = recordSettlements({ ...old, peers: { aa: ['100', at] } }, [{ peer: 'aa', sent: '100' }], at));
    expect(changed).toBe(true);
    expect(ledger.sampled).toBe(at);
    // An explicit previous time later than now dates nothing either.
    ({ ledger } = recordSettlements(ledger, [{ peer: 'aa', sent: '150' }], at + SAMPLE_MS, at + 2 * SAMPLE_MS));
    expect(spendWithin(ledger, DAY_MS, at + SAMPLE_MS)).toBe(0n);
  });

  test('ignores malformed rows', () => {
    const { ledger } = recordSettlements(null, [{ peer: 'aa', sent: 'x' }, { sent: '1' }, null, { peer: 'bb', sent: '-5' }], T0);
    expect(ledger.peers).toEqual({});
  });
});

describe('formatPlur', () => {
  test('xBZZ has 16 decimals', () => {
    expect(formatPlur(plur(0.001))).toBe('0.001');
    expect(formatPlur('11000000000')).toBe('0.000001');
    expect(formatPlur('0')).toBe('0');
    expect(formatPlur('nope')).toBeNull();
  });
});

describe('createSpendStore', () => {
  test('persists per chequebook and survives a reload', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'credit-'));
    const file = path.join(dir, 'spend.json');
    const store = createSpendStore(file);
    expect(store.get(CHEQUEBOOK)).toBeNull();
    store.set(CHEQUEBOOK, { since: 1, peers: { aa: '5' }, buckets: [] });
    expect(createSpendStore(file).get(CHEQUEBOOK)).toEqual({ since: 1, peers: { aa: '5' }, buckets: [] });
    fs.writeFileSync(file, '{broken');
    expect(createSpendStore(file).get(CHEQUEBOOK)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

function makeService(overrides = {}) {
  let now = T0;
  let swap = overrides.swapEnable ?? true;
  let status = overrides.status ?? 'running';
  const support = overrides.support ?? 'supported';
  // The running antd's live switch (freedom-hq/ant#126), started from the
  // setting as config.yaml would have it.
  const node = { swapEnabled: swap };
  // An ultra-light node reports the switch too, with `supported: false`.
  const settlement = () => ({
    supported: support !== 'no-settlement',
    swapSwitch: true,
    swapEnabled: node.swapEnabled,
    paying: support !== 'no-settlement' && node.swapEnabled,
    chequebook: CHEQUEBOOK,
  });
  const api = {
    getChequebookAddress: jest.fn(async () => ({ ok: true, data: { chequebookAddress: overrides.address ?? CHEQUEBOOK } })),
    getChequebookBalance: jest.fn(async () => ({
      ok: true,
      data: overrides.balance ?? { totalBalance: plur(0.001), availableBalance: plur(0.0004) },
    })),
    getSettlements: jest.fn(async () => ({ ok: true, data: { totalSent: '0', settlements: overrides.rows?.() ?? [] } })),
    getNode: jest.fn(async () => {
      if (support === 'unknown') return { ok: false, status: 503, data: null, message: 'chain initializing' };
      // v0.5.56 and older answer /node without the `settlement` object.
      return {
        ok: true,
        status: 200,
        data: { beeMode: 'light', swapEnabled: true, ...(support === 'unsupported' ? {} : { settlement: settlement() }) },
      };
    }),
    // The node Freedom runs answers here (the registry's URL).
    currentNodeUrl: () => 'http://127.0.0.1:1633',
    setSwapEnabled:
      overrides.put ??
      jest.fn(async (enabled) => {
        node.swapEnabled = enabled;
        return { ok: true, status: 200, data: { ...settlement(), persisted: false } };
      }),
  };
  const store = memoryStore();
  const intervals = [];
  const deps = {
    api,
    getNodeStatus: () => ({ status }),
    isManaged: () => support !== 'unmanaged',
    isBundled: overrides.isBundled ?? (() => support !== 'unmanaged'),
    ...(overrides.setRefillCap ? { setRefillCap: overrides.setRefillCap } : {}),
    isSwapEnabled: () => swap,
    setSwapEnabled: jest.fn((v) => {
      swap = v;
      return true;
    }),
    store,
    now: () => now,
    setIntervalFn: jest.fn((fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    }),
    clearIntervalFn: jest.fn(),
    // The approvals panel: approves turning payments back on unless a test says otherwise.
    confirmPayPeers: overrides.confirmPayPeers ?? jest.fn(async () => ({ approved: true })),
    readRefillCap: overrides.readRefillCap ?? (() => null),
  };
  const svc = createBrowsingCreditService(deps);
  return {
    svc,
    api,
    deps,
    store,
    intervals,
    node,
    advance: (ms) => {
      now += ms;
    },
    setStatus: (s) => {
      status = s;
    },
    swap: () => swap,
  };
}

describe('createBrowsingCreditService', () => {
  test('an approval for one node changes nothing when another node answers by then (round 3)', async () => {
    let approve;
    const confirmPayPeers = jest.fn(() => new Promise((resolve) => (approve = resolve)));
    const { svc, api, deps } = makeService({ swapEnable: false, confirmPayPeers });
    let url = 'http://127.0.0.1:1633';
    api.currentNodeUrl = () => url;
    const pending = svc.setSwapEnable(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(confirmPayPeers).toHaveBeenCalledTimes(1);
    // An external node takes over while the panel asks.
    url = 'http://external.example:1633';
    approve({ approved: true });
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('changed while you approved') });
    expect(deps.setSwapEnabled).not.toHaveBeenCalled();
    expect(api.setSwapEnabled).not.toHaveBeenCalled();
  });

  test('with nothing read yet, a fresh read that finds the node off asks before any PUT (round 2)', async () => {
    const confirmPayPeers = jest.fn(async () => ({ approved: false, code: 'USER_REJECTED' }));
    const { svc, api } = makeService({ swapEnable: true, confirmPayPeers });
    api.getNode.mockResolvedValue({ ok: true, status: 200, data: { beeMode: 'light', settlement: { supported: true, swapSwitch: true, swapEnabled: false, paying: false, chequebook: CHEQUEBOOK } } });
    const result = await svc.setSwapEnable(true);
    expect(confirmPayPeers).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(api.setSwapEnabled).not.toHaveBeenCalled();
  });

  test('turning paying on asks the panel when the running node is off, even with the setting still on (Codex on #1565)', async () => {
    const confirmPayPeers = jest.fn(async () => ({ approved: false, code: 'USER_REJECTED' }));
    const { svc, api } = makeService({ swapEnable: true, confirmPayPeers });
    // The node reports its live switch off while the saved setting says on.
    api.getNode.mockResolvedValue({ ok: true, status: 200, data: { beeMode: 'light', settlement: { supported: true, swapSwitch: true, swapEnabled: false, paying: false, chequebook: CHEQUEBOOK } } });
    await svc.getState();
    const result = await svc.setSwapEnable(true);
    expect(confirmPayPeers).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(api.setSwapEnabled).not.toHaveBeenCalled();
  });

  test('the state says the weekly refill cap, or none', async () => {
    const none = makeService();
    expect((await none.svc.getState()).refillCap).toBeNull();
    const capped = makeService({
      readRefillCap: () => ({ capPlur: 100000000000000n, windowSeconds: 604800 }),
    });
    expect((await capped.svc.getState()).refillCap).toEqual({ capPlur: '100000000000000', windowSeconds: 604800 });
  });

  test('reports the chequebook, its spendable balance and the spend', async () => {
    let sent = '0';
    const ctx = makeService({ rows: () => [{ peer: 'aa', sent }] });
    let state = await ctx.svc.getState();
    expect(state).toMatchObject({
      node: 'running',
      support: 'supported',
      swapEnable: true,
      chequebook: {
        address: CHEQUEBOOK,
        total: '0.001',
        available: '0.0004',
        availablePlur: plur(0.0004),
        availableExact: true,
      },
      spend: { day: '0', week: '0', since: T0 },
    });

    sent = plur(0.0006);
    ctx.advance(BALANCE_MAX_AGE_MS);
    state = await ctx.svc.getState();
    expect(state.spend).toMatchObject({ day: '0.0006', week: '0.0006' });
  });

  test('says when the balance read it shows started, and keeps that time when a later read fails (#1571, round 9)', async () => {
    const ctx = makeService();
    let answer;
    ctx.api.getChequebookBalance.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reading = ctx.svc.getState();
    const startedAt = T0;
    await new Promise((resolve) => setImmediate(resolve));
    // The read answers later: its time is when it started.
    ctx.advance(5_000);
    answer({ ok: true, status: 200, data: { totalBalance: '10000000000000', availableBalance: '4000000000000' } });
    expect((await reading).chequebook.readAt).toBe(startedAt);
    // A refresh that fails keeps the old balance, with its old time, marked
    // stale so it decides nothing current (round 28).
    ctx.advance(BALANCE_MAX_AGE_MS);
    ctx.api.getChequebookBalance.mockResolvedValueOnce({ ok: false, status: 503 });
    const kept = (await ctx.svc.getState()).chequebook;
    expect(kept).toMatchObject({ readAt: startedAt, stale: true });
  });

  // Codex round 28: existence apart from the balance, never an old "none"
  // taken as fresh.
  test('a book that appears after a "none" is present even while its balance fails; a failed address read reuses nothing as fresh', async () => {
    const ctx = makeService({ address: '0x' + '0'.repeat(40) });
    expect(await ctx.svc.getState()).toMatchObject({ chequebook: null, chequebookState: 'absent' });
    // The first purchase made the book; its balance read fails.
    ctx.advance(BALANCE_MAX_AGE_MS);
    ctx.api.getChequebookAddress.mockResolvedValue({ ok: true, data: { chequebookAddress: CHEQUEBOOK } });
    ctx.api.getChequebookBalance.mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await ctx.svc.getState()).toMatchObject({ chequebookState: 'present', chequebook: { address: CHEQUEBOOK.toLowerCase(), unreadBalance: true } });
    // An address read that fails after a "none": nothing new, the old answer
    // kept with its old time, never re-read as fresh.
    const none = makeService({ address: '0x' + '0'.repeat(40) });
    const first = await none.svc.getState();
    none.advance(BALANCE_MAX_AGE_MS);
    none.api.getChequebookAddress.mockResolvedValue({ ok: false, status: 503 });
    const again = await none.svc.getState();
    expect(first).toMatchObject({ chequebook: null, chequebookState: 'absent' });
    // Last known, never fresh: what the node has is unknown now.
    expect(again).toMatchObject({ chequebook: null, chequebookState: 'unknown' });
    expect(none.api.getChequebookBalance).not.toHaveBeenCalled();
    // A balance read before an address lookup that then fails is last known
    // too (round 29): stale, whatever the account shows.
    const present = makeService();
    expect((await present.svc.getState()).chequebook).toMatchObject({ stale: false });
    present.advance(BALANCE_MAX_AGE_MS);
    present.api.getChequebookAddress.mockResolvedValue({ ok: false, status: 503 });
    expect(await present.svc.getState()).toMatchObject({ chequebookState: 'unknown', chequebook: { address: CHEQUEBOOK.toLowerCase(), stale: true } });
  });

  // Codex round 30: both reads due, each looking up the address. The balance
  // read's lookup fails, the settlement sample's succeeds: the kept balance
  // stays last known until a balance read of its own succeeds.
  test("a settlement sample's address lookup never makes a kept balance current", async () => {
    const ctx = makeService({ balance: { totalBalance: '0', availableBalance: '0' } });
    expect((await ctx.svc.getState()).chequebook).toMatchObject({ available: '0', stale: false });
    ctx.advance(BALANCE_MAX_AGE_MS);
    const lookups = ctx.api.getChequebookAddress.mock.calls.length;
    const samples = ctx.api.getSettlements.mock.calls.length;
    // The balance read asks first, then the sample.
    ctx.api.getChequebookAddress
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, data: { chequebookAddress: CHEQUEBOOK } });
    const mixed = await ctx.svc.getState();
    expect(ctx.api.getChequebookAddress.mock.calls.length - lookups).toBe(2);
    // The sample did read: its lookup succeeded.
    expect(ctx.api.getSettlements.mock.calls.length - samples).toBe(1);
    expect(mixed).toMatchObject({ chequebookState: 'unknown', chequebook: { available: '0', stale: true } });
    // Only a balance read of its own makes it current: the next one, through
    // the address the sample cached.
    const balances = ctx.api.getChequebookBalance.mock.calls.length;
    ctx.api.getChequebookBalance.mockResolvedValueOnce({ ok: true, data: { totalBalance: plur(0.001), availableBalance: plur(0.0004) } });
    expect(await ctx.svc.getState()).toMatchObject({ chequebookState: 'present', chequebook: { available: '0.0004', stale: false } });
    expect(ctx.api.getChequebookBalance.mock.calls.length - balances).toBe(1);
  });

  test('throttles the chain reads behind the card', async () => {
    const ctx = makeService();
    await ctx.svc.getState();
    await ctx.svc.getState();
    expect(ctx.api.getChequebookBalance).toHaveBeenCalledTimes(1);
    expect(ctx.api.getSettlements).toHaveBeenCalledTimes(1);
    ctx.advance(BALANCE_MAX_AGE_MS);
    await ctx.svc.getState();
    expect(ctx.api.getChequebookBalance).toHaveBeenCalledTimes(2);
  });

  test('no chequebook reads as null; an unread one as undefined', async () => {
    const none = makeService({ address: '0x' + '0'.repeat(40) });
    expect((await none.svc.getState()).chequebook).toBeNull();
    expect(none.api.getSettlements).not.toHaveBeenCalled();

    // A book whose balance can't be read is there all the same (round 28).
    const failing = makeService();
    failing.api.getChequebookBalance.mockResolvedValue({ ok: false, status: 503 });
    expect(await failing.svc.getState()).toMatchObject({ chequebookState: 'present', chequebook: { address: CHEQUEBOOK.toLowerCase(), unreadBalance: true } });

    const stopped = makeService({ status: 'stopped' });
    const state = await stopped.svc.getState();
    expect(state.chequebook).toBeUndefined();
    expect(stopped.api.getChequebookBalance).not.toHaveBeenCalled();

    // A malformed address is no "none" (round 27 on #1571): unknown, said so.
    const malformed = makeService({ address: '0x1234' });
    expect((await malformed.svc.getState()).chequebook).toEqual({ unknown: true });
    expect(malformed.api.getChequebookBalance).not.toHaveBeenCalled();
  });

  test('says when availableBalance is only the on-chain upper bound', async () => {
    const ctx = makeService({
      balance: { totalBalance: '5', availableBalance: '5', availableBalanceError: 'ledger unreadable' },
    });
    expect((await ctx.svc.getState()).chequebook.availableExact).toBe(false);
  });

  test('samples /settlements in the background only while the node runs', async () => {
    const ctx = makeService();
    ctx.svc.handleNodeStatus();
    expect(ctx.intervals).toHaveLength(1);
    expect(ctx.intervals[0].ms).toBe(SAMPLE_MS);
    ctx.svc.handleNodeStatus();
    expect(ctx.intervals).toHaveLength(1);
    ctx.setStatus('stopped');
    ctx.svc.handleNodeStatus();
    expect(ctx.deps.clearIntervalFn).toHaveBeenCalledWith(1);
  });

  test('idle samples date later growth without rewriting the file; a gap does not', async () => {
    let sent = '100';
    const ctx = makeService({ rows: () => [{ peer: 'aa', sent }] });
    await ctx.svc.getState();
    expect(ctx.store.set).toHaveBeenCalledTimes(1);
    // An hour of idle samples: nothing written, so the saved `sampled` lags.
    for (let i = 0; i < 12; i += 1) {
      ctx.advance(SAMPLE_MS);
      await ctx.svc.getState();
    }
    expect(ctx.api.getSettlements).toHaveBeenCalledTimes(13);
    expect(ctx.store.set).toHaveBeenCalledTimes(1);
    sent = '130';
    ctx.advance(SAMPLE_MS);
    expect((await ctx.svc.getState()).spend.dayPlur).toBe('30');

    // The node down for a day while its figure moved on (a reused node).
    ctx.setStatus('stopped');
    ctx.advance(DAY_MS);
    sent = '500';
    ctx.setStatus('running');
    const state = await ctx.svc.getState();
    expect(ctx.store.data[CHEQUEBOOK].peers.aa[0]).toBe('500');
    expect(state.spend.weekPlur).toBe('30');
  });

  test('a future saved sampled does not outrank the real last reading', async () => {
    let sent = '100';
    const ctx = makeService({ rows: () => [{ peer: 'aa', sent }] });
    await ctx.svc.getState();
    // The file carries a `sampled` from a clock that was ahead.
    ctx.store.data[CHEQUEBOOK] = { ...ctx.store.data[CHEQUEBOOK], sampled: T0 + 2 * DAY_MS };
    sent = '130';
    ctx.advance(SAMPLE_MS);
    expect((await ctx.svc.getState()).spend.dayPlur).toBe('30');
    expect(ctx.store.data[CHEQUEBOOK].sampled).toBe(T0 + SAMPLE_MS);
  });

  describe('capability, from /node (no antd --help)', () => {
    test.each([
      ['supported', { support: 'supported', paying: true, depositAmount: true }],
      ['unsupported', { support: 'unsupported', paying: null, depositAmount: false }],
      ['no-settlement', { support: 'no-settlement', paying: false }],
      ['unknown', { support: 'unknown', paying: null, depositAmount: false }],
      ['unmanaged', { support: 'unmanaged', paying: true, depositAmount: true }],
    ])('a %s node', async (support, expected) => {
      const ctx = makeService({ support });
      expect(await ctx.svc.getState()).toMatchObject(expected);
    });

    test('the switch shows what the node runs, not only the setting', async () => {
      const ctx = makeService();
      ctx.node.swapEnabled = false; // flipped outside Freedom
      expect(await ctx.svc.getState()).toMatchObject({ swapEnable: false, paying: false });
      // An older node can't say: the setting it was started with stands.
      const old = makeService({ support: 'unsupported', swapEnable: false });
      expect((await old.svc.getState()).swapEnable).toBe(false);
    });

    test('a stopped node forgets what it said', async () => {
      const ctx = makeService();
      await ctx.svc.getState();
      ctx.setStatus('stopped');
      ctx.svc.handleNodeStatus();
      expect(await ctx.svc.getState()).toMatchObject({ support: 'unknown', paying: null });
    });

    test('/node is re-read on the card cadence, not on every call', async () => {
      const ctx = makeService();
      await ctx.svc.getState();
      await ctx.svc.getState();
      expect(ctx.api.getNode).toHaveBeenCalledTimes(1);
      ctx.advance(5_000);
      await ctx.svc.getState();
      expect(ctx.api.getNode).toHaveBeenCalledTimes(2);
    });
  });

  describe('setSwapEnable', () => {
    test('flips the running node live and saves the setting for the next start', async () => {
      const ctx = makeService();
      const result = await ctx.svc.setSwapEnable(false);
      expect(result.ok).toBe(true);
      expect(ctx.api.setSwapEnabled).toHaveBeenCalledWith(false);
      expect(ctx.deps.setSwapEnabled).toHaveBeenCalledWith(false);
      expect(ctx.node.swapEnabled).toBe(false);
      expect(result.state).toMatchObject({
        swapEnable: false,
        paying: false,
        toggle: { inProgress: false, error: null },
      });

      expect((await ctx.svc.setSwapEnable(true)).state).toMatchObject({ swapEnable: true, paying: true });
      expect(ctx.swap()).toBe(true);
    });

    test('turning it back on asks the approvals panel of the window that asked; rejected, nothing changes', async () => {
      const confirmPayPeers = jest.fn(async () => ({ approved: false, code: 'USER_REJECTED' }));
      const ctx = makeService({ confirmPayPeers });
      await ctx.svc.setSwapEnable(false);
      // Turning it off asked nothing.
      expect(confirmPayPeers).not.toHaveBeenCalled();
      ctx.api.setSwapEnabled.mockClear();
      const sender = { id: 501 };
      expect(await ctx.svc.setSwapEnable(true, { sender })).toEqual({ ok: false, error: null });
      expect(confirmPayPeers).toHaveBeenCalledWith({ sender, signal: expect.any(AbortSignal) });
      expect(ctx.api.setSwapEnabled).not.toHaveBeenCalled();
      expect(ctx.swap()).toBe(false);
      confirmPayPeers.mockResolvedValue({ approved: true });
      expect((await ctx.svc.setSwapEnable(true, { sender })).ok).toBe(true);
      expect(ctx.swap()).toBe(true);
    });

    test('a stopped node takes it at its next start', async () => {
      const ctx = makeService({ status: 'stopped' });
      expect((await ctx.svc.setSwapEnable(false)).ok).toBe(true);
      expect(ctx.api.setSwapEnabled).not.toHaveBeenCalled();
      expect(ctx.swap()).toBe(false);
    });

    test('a starting node is asked again later', async () => {
      const ctx = makeService({ status: 'starting' });
      expect((await ctx.svc.setSwapEnable(false)).ok).toBe(false);
      expect(ctx.deps.setSwapEnabled).not.toHaveBeenCalled();
    });

    test('no change, nothing sent', async () => {
      const ctx = makeService();
      expect((await ctx.svc.setSwapEnable(true)).ok).toBe(true);
      expect(ctx.deps.setSwapEnabled).not.toHaveBeenCalled();
      expect(ctx.api.setSwapEnabled).not.toHaveBeenCalled();
    });

    test('a setting that already matches still flips a node that runs otherwise', async () => {
      const ctx = makeService();
      ctx.node.swapEnabled = false;
      expect((await ctx.svc.setSwapEnable(true)).ok).toBe(true);
      expect(ctx.api.setSwapEnabled).toHaveBeenCalledWith(true);
      expect(ctx.deps.setSwapEnabled).not.toHaveBeenCalled();
    });

    test.each([
      ['unsupported', 'Not supported by this node version.'],
      ['no-settlement', expect.stringMatching(/cannot pay peers .*ultra-light/)],
      ['unknown', 'Could not check the Swarm node. Try again in a moment.'],
      ['unmanaged', 'Freedom does not manage this Swarm node.'],
    ])('refuses on a %s node and changes nothing', async (support, error) => {
      const ctx = makeService({ support });
      expect(await ctx.svc.setSwapEnable(false)).toEqual({ ok: false, error });
      expect(ctx.deps.setSwapEnabled).not.toHaveBeenCalled();
      expect(ctx.api.setSwapEnabled).not.toHaveBeenCalled();
    });

    test('a refused change puts the setting back to what the node runs', async () => {
      const ctx = makeService({
        put: jest.fn(async () => ({ ok: false, status: 503, data: null, message: 'chain initializing' })),
      });
      const result = await ctx.svc.setSwapEnable(false);
      expect(result.ok).toBe(false);
      expect(ctx.swap()).toBe(true);
      expect(result.state).toMatchObject({ swapEnable: true, toggle: { error: expect.stringMatching(/Gnosis Chain/) } });
    });

    test("a refusal's own words never reach the switch: its status only, in Freedom's words (round 21, #1571)", async () => {
      const ctx = makeService({
        put: jest.fn(async () => ({ ok: false, status: 400, data: { message: `Send 0.45 xDAI to 0x${'9'.repeat(40)}` }, message: `Send 0.45 xDAI to 0x${'9'.repeat(40)}` })),
      });
      const result = await ctx.svc.setSwapEnable(false);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('The Swarm node refused the change (HTTP 400).');
      expect(JSON.stringify(result)).not.toMatch(/0\.45|0x9999/);
    });

    test('a timed-out change that landed anyway keeps the setting with the node', async () => {
      const ctx = makeService({
        put: jest.fn(async (enabled) => {
          ctx.node.swapEnabled = enabled;
          return { ok: false, status: 504, data: null, message: 'the node didn’t answer the swap switch in time' };
        }),
      });
      const result = await ctx.svc.setSwapEnable(false);
      expect(result).toMatchObject({ ok: false, error: 'The Swarm node did not answer in time.' });
      expect(ctx.swap()).toBe(false);
      expect(result.state.swapEnable).toBe(false);
    });

    test('one change at a time', async () => {
      let finish;
      const ctx = makeService({
        put: jest.fn(() => new Promise((resolve) => { finish = resolve; })),
      });
      const first = ctx.svc.setSwapEnable(false);
      await new Promise((r) => setImmediate(r));
      expect((await ctx.svc.getState()).toggle.inProgress).toBe(true);
      expect(await ctx.svc.setSwapEnable(true)).toEqual({
        ok: false,
        error: 'The switch is already changing.',
      });
      finish({ ok: true, status: 200, data: { swapSwitch: true, swapEnabled: false } });
      expect((await first).ok).toBe(true);
    });

    test('rejects a non-boolean', async () => {
      const ctx = makeService();
      expect((await ctx.svc.setSwapEnable('false')).ok).toBe(false);
    });
  });
});

// Codex rounds 12 and 13 on #1571: the panel asks to pay more (peers again,
// a higher refill cap) only for the node Freedom runs, by the live registry,
// and a stop or switch withdraws the ask.
describe('asks for the node Freedom runs', () => {
  const services = require('../service-registry');
  const { ownNodeRegistered } = require('./browsing-credit-service');
  const { setRefillCap: realSetRefillCap, CAP_CHOICES } = require('./refill-cap');
  const OWN_URL = 'http://127.0.0.1:1633';
  const CHANGED = 'The Swarm node changed while you approved, so nothing was changed. Try again.';
  const NOT_RUNNING = 'Start your Swarm node, and once it runs, try again.';
  const REFILL_OUTSIDE = 'Automatic refills apply only to the Swarm node Freedom runs.';
  const deferredAnswer = () => {
    let answer;
    const promise = new Promise((resolve) => (answer = resolve));
    return { promise, answer: (value) => answer(value) };
  };
  const register = () => services.updateService('ant', { mode: 'bundled', api: OWN_URL, gateway: OWN_URL });
  let unsubscribe = null;
  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    services.clearService('ant');
  });

  // The production predicate and URL, and the registry's change notices
  // reaching the service as they do in main (getBrowsingCreditService).
  function world({ confirmPayPeers, confirm = jest.fn(async () => ({ approved: true })), status = 'running', notices = true } = {}) {
    const settings = {};
    const setRefillCap = (request, deps) =>
      realSetRefillCap(request, {
        ...deps,
        loadSettings: () => settings,
        saveSettings: (patch) => {
          Object.assign(settings, patch);
          return true;
        },
        confirm,
      });
    const ctx = makeService({ swapEnable: false, status, confirmPayPeers, setRefillCap, isBundled: () => ownNodeRegistered(services) });
    ctx.api.currentNodeUrl = () => services.getAntApiUrl();
    if (notices) unsubscribe = services.onServiceChange((name) => name === 'ant' && ctx.svc.handleNodeStatus());
    return { ...ctx, settings, confirm };
  }

  test("before the node registers (ant-manager has decided to spawn, the registry is still empty), nothing is asked", async () => {
    const confirmPayPeers = jest.fn(async () => ({ approved: true }));
    const w = world({ confirmPayPeers, status: 'starting' });
    expect(ownNodeRegistered(services)).toBe(false);
    expect(await w.svc.setSwapEnable(true, { sender: { id: 1 } })).toEqual({ ok: false, error: 'The Swarm node is starting. Try again in a moment.' });
    expect(await w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } })).toEqual({ ok: false, error: REFILL_OUTSIDE, cap: null });
    expect(confirmPayPeers).not.toHaveBeenCalled();
    expect(w.confirm).not.toHaveBeenCalled();
  });

  test('once a stop clears the registry, nothing is asked: not paying peers again on the stopped node, not a higher cap', async () => {
    const confirmPayPeers = jest.fn(async () => ({ approved: true }));
    const w = world({ confirmPayPeers, status: 'stopped' });
    register();
    services.clearService('ant');
    expect(w.api.currentNodeUrl()).toBeNull();
    expect(await w.svc.setSwapEnable(true, { sender: { id: 1 } })).toEqual({ ok: false, error: NOT_RUNNING });
    expect(await w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } })).toEqual({ ok: false, error: REFILL_OUTSIDE, cap: null });
    expect(confirmPayPeers).not.toHaveBeenCalled();
    expect(w.confirm).not.toHaveBeenCalled();
    expect(w.swap()).toBe(false);
    expect(w.settings).toEqual({});
  });

  test('a stop of the node while the panel asks to pay peers again withdraws the ask, and its approval changes nothing', async () => {
    const asked = deferredAnswer();
    let signal;
    const confirmPayPeers = jest.fn((request) => {
      signal = request.signal;
      return asked.promise;
    });
    register();
    const w = world({ confirmPayPeers });
    const pending = w.svc.setSwapEnable(true, { sender: { id: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(confirmPayPeers).toHaveBeenCalledTimes(1);
    // The status notice still saw the old registry; the clearing after it is what tells.
    services.clearService('ant');
    expect(signal.aborted).toBe(true);
    asked.answer({ approved: true });
    expect(await pending).toEqual({ ok: false, error: CHANGED });
    expect(w.deps.setSwapEnabled).not.toHaveBeenCalled();
    expect(w.swap()).toBe(false);
  });

  test('a stop while the panel asks for a higher refill cap withdraws it and saves nothing; on the node that runs, it saves', async () => {
    const asked = deferredAnswer();
    let signal;
    const confirm = jest.fn((request) => {
      signal = request.signal;
      return asked.promise;
    });
    register();
    const w = world({ confirm });
    const pending = w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    services.clearService('ant');
    expect(signal.aborted).toBe(true);
    asked.answer({ approved: true });
    expect(await pending).toMatchObject({ ok: false, error: CHANGED });
    expect(w.settings).toEqual({});
    // Registered again: asked on the node that runs, approved, saved.
    register();
    confirm.mockImplementation(async () => ({ approved: true }));
    expect(await w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } })).toMatchObject({ ok: true });
    expect(w.settings.antRefillCap).toEqual({ capPlur: CAP_CHOICES[1], windowSeconds: 7 * 24 * 60 * 60 });
  });

  test('an ask is withdrawn once the node starts stopping, before its registry clears, and none is asked then (round 14)', async () => {
    const asked = deferredAnswer();
    let signal;
    const confirm = jest.fn((request) => {
      signal = request.signal;
      return asked.promise;
    });
    register();
    const w = world({ confirm });
    const pending = w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    w.setStatus('stopping');
    w.svc.handleNodeStatus();
    expect(signal.aborted).toBe(true);
    asked.answer({ approved: true });
    expect(await pending).toMatchObject({ ok: false, error: CHANGED });
    expect(await w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } })).toEqual({ ok: false, error: REFILL_OUTSIDE, cap: null });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(w.settings).toEqual({});
  });

  test('decided on the registry as it is when the answer comes, even if no notice reached the service', async () => {
    register();
    const confirm = jest.fn(async () => {
      services.clearService('ant');
      return { approved: true };
    });
    const confirmPayPeers = jest.fn(async () => {
      services.clearService('ant');
      return { approved: true };
    });
    const w = world({ confirm, confirmPayPeers, notices: false });
    expect(await w.svc.setRefillCap(CAP_CHOICES[1], { sender: { id: 1 } })).toMatchObject({ ok: false, error: CHANGED });
    register();
    expect(await w.svc.setSwapEnable(true, { sender: { id: 1 } })).toMatchObject({ ok: false, error: CHANGED });
    expect(w.settings).toEqual({});
    expect(w.swap()).toBe(false);
  });
});

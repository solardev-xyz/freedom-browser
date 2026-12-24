'use strict';

/**
 * The publish setup service, the real spend policy and the real chain bridge
 * together (Codex, round 4 on #1565): a fake panel approves a buy, a top-up
 * and an extension; a fake Ant signs the transactions Ant v0.5.81 builds for
 * each (funding.rs, chequebook_store.rs) and broadcasts them through the
 * bridge; what the bridge lets out and refuses must match the approval.
 */

const http = require('node:http');
const { Wallet, Interface } = require('ethers');

jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { startAntChainBridge } = require('./ant-chain-bridge');
const { createNodeSpendPolicy, CONTRACTS, SELECTORS } = require('./node-spend-policy');
const { createPublishSetupService, createMemoryPendingStore } = require('./publish-setup-service');

const erc20 = new Interface(['function approve(address,uint256)', 'function transfer(address,uint256)']);
const postage = new Interface([
  'function createBatch(address,uint256,uint8,uint8,bytes32,bool)',
  'function topUp(bytes32,uint256)',
]);
const helper = new Interface(['function swapXdaiForBzz(address,uint256)']);

const CHEQUEBOOK = '0x' + 'cb'.repeat(20);
// The book a first buy's node deploys after it answers (Codex round 39).
const NEW_BOOK = '0x' + 'b0'.repeat(20);
const factory = new Interface(['function deploySimpleSwap(address,uint256,bytes32)']);
const BATCH = 'ab'.repeat(32);
// 30 days at 126 PLUR a block: a multiple of 518,400 blocks, as Ant prices it (funding.rs).
const PER_CHUNK = 126n * 518_400n;
// Ant v0.5.81's fixed gas price and per-method limits (tx.rs).
const GAS_PRICE = 2_000_000_000n;
const GAS = {
  [erc20.getFunction('approve').selector]: 100_000n,
  [erc20.getFunction('transfer').selector]: 100_000n,
  [postage.getFunction('createBatch').selector]: 1_000_000n,
  [postage.getFunction('topUp').selector]: 1_000_000n,
  [helper.getFunction('swapXdaiForBzz').selector]: 400_000n,
};
const SWAP = 432_000_000_000_000_000n;
const RESERVE = 15_000_000_000_000_000n;
const DEPOSIT = 10_000_000_000_000n; // 0.001 xBZZ

const ok = (data) => ({ ok: true, status: 200, data, message: null });
const fail = (status, message) => ({ ok: false, status, data: null, message });

function post(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function until(check, ms = 3_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A world: the node wallet, the real policy and bridge, a fake Ant and the setup service. */
async function world({ approve = async () => ({ approved: true }), firstRun = false, refillCap = null, rejectTransfers = false, uncertainTransfers = false, uncertainBatches = false, onSettle = null, holdSettlement = false, propagating = false, swapsPending = false, transfersPending = false, deferTransfers = false, holdTransfers = false, pendingSwapStore = createMemoryPendingStore(), pendingStore = createMemoryPendingStore() } = {}) {
  const wallet = Wallet.createRandom();
  let nonce = 0;
  const broadcasts = [];
  // holdTransfers: a transfer's broadcast waits for the test, which says
  // whether the chain took it or it was never sent (rejected).
  let heldTransfer = null;
  // The next transaction the chain takes reverts (revertNext()).
  let revertNext = false;
  const router = {
    request: jest.fn(async () => ({ result: '0x0', source: 'direct' })),
    broadcastRawTransaction: jest.fn(async (_chain, raw, opts = {}) => {
      const { Transaction } = require('ethers');
      const tx = Transaction.from(raw);
      const isTransfer = tx.to?.toLowerCase() === CONTRACTS.BZZ && tx.data.startsWith(erc20.getFunction('transfer').selector);
      // deferTransfers: the transfer is handed to the chain and its outcome
      // only comes when the request is cut short, as uncertain (the core's
      // cancelled broadcast that may already have gone out).
      if (deferTransfers && isTransfer) {
        return new Promise((resolve) => {
          const answer = () => resolve({ result: tx.hash, source: 'direct', outcome: 'uncertain' });
          if (opts.signal?.aborted) answer();
          else opts.signal?.addEventListener('abort', answer, { once: true });
        });
      }
      if (holdTransfers && isTransfer) {
        return new Promise((resolve, reject) => {
          heldTransfer = (outcome) =>
            outcome === 'rejected'
              ? reject(Object.assign(new Error('nonce too low'), { code: -32000, outcome: 'rejected' }))
              : resolve({ result: tx.hash, source: 'direct' });
        });
      }
      if (rejectTransfers && isTransfer) {
        throw Object.assign(new Error('nonce too low'), { code: -32000, outcome: 'rejected' });
      }
      if (uncertainTransfers && isTransfer) return { result: tx.hash, source: 'direct', outcome: 'uncertain' };
      const isBatch = tx.to?.toLowerCase() === CONTRACTS.POSTAGE && tx.data.startsWith(postage.getFunction('createBatch').selector);
      if (uncertainBatches && isBatch) return { result: tx.hash, source: 'direct', outcome: 'uncertain' };
      broadcasts.push(tx);
      // A transaction the test said reverts: its receipt says 0x0 from the
      // moment it was sent (a lookup can come at once).
      if (revertNext) {
        revertNext = false;
        receiptStatus.set(tx.hash, '0x0');
      }
      // The wallet's xBZZ moves as the chain would move it: a swap adds its
      // minimum, a batch payment and a transfer take theirs.
      const selector = tx.data.slice(0, 10);
      // swapsPending: a swap sent but not mined yet, so the mined balances stay.
      if (selector === helper.getFunction('swapXdaiForBzz').selector && !swapsPending) walletBzz += helper.decodeFunctionData('swapXdaiForBzz', tx.data)[1];
      if (selector === erc20.getFunction('transfer').selector) walletBzz -= erc20.decodeFunctionData('transfer', tx.data)[1];
      if (selector === postage.getFunction('createBatch').selector) {
        const [, perChunk, depth] = postage.decodeFunctionData('createBatch', tx.data);
        walletBzz -= perChunk * 2n ** BigInt(depth);
      }
      if (selector === postage.getFunction('topUp').selector) walletBzz -= postage.decodeFunctionData('topUp', tx.data)[1] * 2n ** 20n;
      return { result: tx.hash, source: 'direct' };
    }),
  };
  let refillLog = [];
  const policy = createNodeSpendPolicy({
    getRefillCap: () => refillCap,
    // The factory deployed this chequebook, and this wallet issues it.
    ethCall: async ({ data }) => (data.startsWith(`0x${SELECTORS.issuer}`) ? `0x${'0'.repeat(24)}${wallet.address.slice(2).toLowerCase()}` : '0x' + '0'.repeat(63) + '1'),
    refillStore: { load: () => refillLog, save: (entries) => ((refillLog = entries), true) },
  });
  const bridge = await startAntChainBridge({
    router,
    log: { info() {}, warn() {}, error() {}, debug() {}, verbose() {} },
    allowBroadcast: true,
    screenBroadcast: (tx) => policy.screen(tx),
  });

  /** One signed transaction through the bridge: its RPC reply. */
  async function send(to, data, value = 0n) {
    const raw = await wallet.signTransaction({ to, data, value, nonce: nonce++, chainId: 100, gasLimit: GAS[data.slice(0, 10)] ?? 100_000n, gasPrice: GAS_PRICE });
    return post(bridge.url, { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] });
  }
  /** Ant's steps in order; the first refused one fails the write as Ant reports it. */
  async function steps(list) {
    for (const [step, to, data, value] of list) {
      const reply = await send(to, data, value);
      if (reply.error) return fail(502, `${step}: ${reply.error.message}`);
    }
    return null;
  }

  // Its countdown is Ant's for PER_CHUNK left at 126 (round 54: an
  // extension needs to know the batch outlives its top-up).
  let stamps = [{ batchID: BATCH, usable: true, depth: 20, batchTTL: 2_592_000 }];
  // The node wallet's xBZZ, as the fake chain moves it.
  let walletBzz = 0n;
  let heldSettlement = null;
  let status = 'running';
  // The node process: its spawn time, a new one after a stop and start.
  let spawn = 1;
  let depositPlur = 0n;
  // firstRun: no book until the node deploys one after a buy answers, and
  // says its address only after it sent the deposit (Ant v0.5.81, antd
  // main.rs): the deposit read says none, managed, the target, no shortfall.
  let book = firstRun ? null : CHEQUEBOOK;
  const quote = (overrides = {}) => ({
    depth: 20,
    days: 30,
    amountPerChunk: PER_CHUNK.toString(),
    planCostPlur: (PER_CHUNK * 2n ** 20n).toString(),
    settlementDepositPlur: DEPOSIT.toString(),
    walletAddress: wallet.address,
    walletBzzPlur: '0',
    walletXdaiWei: (SWAP + RESERVE).toString(),
    bzzToAcquirePlur: (PER_CHUNK * 2n ** 20n + DEPOSIT).toString(),
    swapInputWei: SWAP.toString(),
    gasReserveWei: RESERVE.toString(),
    xdaiRequiredWei: (SWAP + RESERVE).toString(),
    xdaiToSendWei: '0',
    sufficientFunds: true,
    ...overrides,
  });
  const fallback = async () => fail(404, 'Not Found');
  const ant = {
    currentNodeUrl: () => 'http://127.0.0.1:1633',
    getHealth: jest.fn(async () => ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' })),
    getNode: jest.fn(async () => ok({ beeMode: 'light' })),
    getReadiness: jest.fn(async () => ok({})),
    getStamps: jest.fn(async () => ok({ stamps })),
    getAddresses: jest.fn(async () => ok({ ethereum: wallet.address })),
    getStorageQuote: jest.fn(async ({ batchId } = {}) => ok(batchId ? quote({ settlementDepositPlur: '0', bzzToAcquirePlur: (PER_CHUNK * 2n ** 20n).toString() }) : quote())),
    getSettlementDeposit: jest.fn(async () =>
      ok({
        chequebook: book,
        managed: true,
        depositPlur: book ? depositPlur.toString() : '0',
        targetPlur: DEPOSIT.toString(),
        // As Ant computes it (funding.rs): what the book lacks of its target;
        // none for a book not there yet (chainreader.rs).
        shortfallPlur: book && depositPlur < DEPOSIT ? (DEPOSIT - depositPlur).toString() : '0',
        needsTopUp: Boolean(book) && depositPlur < DEPOSIT,
        walletAddress: wallet.address,
        // What the wallet holds, and so what a chosen amount still needs swapping for.
        walletBzzPlur: (walletBzz > 0n ? walletBzz : 0n).toString(),
        // The same wallet the buy's price reads (round 37: a purchase's own
        // deposit read is an observation of it too).
        walletXdaiWei: (SWAP + RESERVE).toString(),
        bzzToAcquirePlur: '0',
        swapInputWei: '0',
        gasReserveWei: RESERVE.toString(),
        xdaiRequiredWei: RESERVE.toString(),
        xdaiToSendWei: '0',
        sufficientFunds: true,
      })
    ),
    // A buy: swap, allowance, batch, then the settlement deposit (funding.rs).
    // A buy as Ant v0.5.81 runs it (funding.rs): the swap with its minimum
    // the xBZZ still needed, the allowance, the batch, then 201; the
    // settlement deposit is scheduled apart from the answer (antd main.rs).
    buyStorage: jest.fn(async ({ depth, amountPerChunk, immutable, maxXdaiWei }) => {
      const cost = BigInt(amountPerChunk) * 2n ** BigInt(depth);
      const failed = await steps([
        ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [wallet.address, cost + DEPOSIT]), BigInt(maxXdaiWei)],
        ['authorise payment', CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, cost])],
        ['create batch', CONTRACTS.POSTAGE, postage.encodeFunctionData('createBatch', [wallet.address, BigInt(amountPerChunk), depth, 16, '0x' + '11'.repeat(32), immutable])],
      ]);
      if (failed) return failed;
      stamps = [...stamps, { batchID: 'cd'.repeat(32), usable: !propagating, propagating, depth, amount: amountPerChunk }];
      const settle = async () => {
        if (!book) {
          // The first buy's book: deployed, the deposit sent inside the
          // auto-deploy, topped up again on enabling it if still short, and
          // only then its address said (antd main.rs, chequebook_store.rs).
          const deployed = await send(CONTRACTS.CHEQUEBOOK_FACTORY, factory.encodeFunctionData('deploySimpleSwap', [wallet.address, 86400n, '0x' + '22'.repeat(32)]));
          if (deployed.error) {
            onSettle?.(deployed);
            return deployed;
          }
          let sent = await send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [NEW_BOOK, DEPOSIT]));
          if (!sent.error) depositPlur += DEPOSIT;
          if (depositPlur < DEPOSIT) {
            sent = await send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [NEW_BOOK, DEPOSIT - depositPlur]));
            if (!sent.error) depositPlur = DEPOSIT;
          }
          book = NEW_BOOK;
          onSettle?.(sent);
          return sent;
        }
        const settled = await send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [book, DEPOSIT]));
        if (!settled.error) depositPlur += DEPOSIT;
        onSettle?.(settled);
        return settled;
      };
      if (holdSettlement) heldSettlement = settle;
      else setTimeout(settle, 20);
      return { ok: true, status: 201, data: { batchID: 'cd'.repeat(32) }, message: null };
    }),
    // An extension as Ant runs it: the swap for its xBZZ, the allowance, then the top-up at the batch's depth.
    extendStorage: jest.fn(async ({ batchId, amountPerChunk, maxXdaiWei }) => {
      const cost = BigInt(amountPerChunk) * 2n ** 20n;
      const failed = await steps([
        ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [wallet.address, cost]), BigInt(maxXdaiWei)],
        ['authorise payment', CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, cost])],
        ['top up batch', CONTRACTS.POSTAGE, postage.encodeFunctionData('topUp', ['0x' + batchId, BigInt(amountPerChunk)])],
      ]);
      return failed || ok({ batchID: batchId });
    }),
    // A chosen amount: one transfer of exactly that amount (chequebook_store.rs).
    topUpSettlementDeposit: jest.fn(async ({ amountPlur }) => {
      const failed = await steps([['deposit into chequebook: deposit transfer', CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)])]]);
      if (failed) return failed;
      depositPlur += BigInt(amountPlur);
      return ok({ deposit: true });
    }),
  };
  const api = new Proxy(ant, { get: (target, name) => target[name] ?? fallback });
  const asks = [];
  // Freedom's service; a restart of Freedom makes another over the same stores.
  // The fake chain's receipts, verified: a broadcast it took is mined (a
  // swap only when swaps aren't held pending); anything else has none yet.
  // A receipt status the test sets (a transfer that reverted on chain).
  const receiptStatus = new Map();
  const getSwapReceipt = async (hash) => {
    const tx = broadcasts.find((sent) => sent.hash === hash);
    const isSwap = tx && tx.data.startsWith(helper.getFunction('swapXdaiForBzz').selector);
    const isTransfer = tx && tx.data.startsWith(erc20.getFunction('transfer').selector);
    const transferPending = typeof transfersPending === 'function' ? transfersPending() : transfersPending;
    if (!tx || (isSwap && swapsPending) || (isTransfer && transferPending)) return { receipt: null, verified: false };
    return { receipt: { transactionHash: tx.hash, blockNumber: '0x1', status: receiptStatus.get(hash) ?? '0x1', from: tx.from, to: tx.to }, verified: true };
  };
  // The service's clock, which a test may move ahead (the receipt backoff).
  let clockAhead = 0;
  const makeService = () => createPublishSetupService({
    now: () => Date.now() + clockAhead,
    pendingSwapStore,
    pendingStore,
    getSwapReceipt,
    // The fake node's reads go through the read boundary, as ant-storage-api.js's do.
    api: require('./node-read-boundary').over(api),
    getNodeStatus: () => ({ status, error: null }),
    getNodeStartedAt: () => (status === 'stopped' ? null : spawn),
    getRegistryMode: () => 'bundled',
    restartNode: async () => {},
    publish: () => {},
    // The vault's own Bee wallet is the node's (#1571).
    readOwnNodeWallet: async () => wallet.address,
    // The postage contract's floor (round 52): one this world's batch clears.
    // The contract's price is the rate the world's prices are at (126:
    // round 56 binds a zero-day resize to it, with its balance); the batch's
    // balance at the block read is the world's 30 days at it (round 60).
    readPostageFloor: async () => ({ minimum: 1n, price: 126n, block: 1n, remaining: PER_CHUNK }),
    readChainBlock: async () => 1n,
    // The fake panel approves every ask, and keeps what it was shown.
    askSpend: async (request) => {
      asks.push(request);
      return approve(request);
    },
    spendPolicy: policy,
  });
  let service = makeService();
  // Freedom quits (the service disposed, as main does before stopping Ant)
  // and starts again: a new service over the same stores and node.
  const restartFreedom = () => {
    service.dispose();
    service = makeService();
    return service;
  };
  const done = async () => {
    service.dispose();
    await bridge.close();
  };
  const setStatus = (next) => {
    if (status === 'stopped' && next === 'running') spawn += 1;
    status = next;
    service.handleNodeStatus();
  };
  return {
    wallet, policy, bridge, router, broadcasts, ant, asks, send, steps, done, setStatus, restartFreedom, pendingSwapStore, pendingStore,
    // The next one the chain takes reverts, its receipt 0x0 from the start.
    revertNext: () => (revertNext = true),
    get service() {
      return service;
    },
    stamps: () => stamps, refillLog: () => refillLog, deposit: () => depositPlur, book: () => book,
    // The transfers the chain took to `to`.
    transfersTo: (to) => broadcasts.filter((sent) => sent.to?.toLowerCase() === CONTRACTS.BZZ && sent.data.startsWith(erc20.getFunction('transfer').selector) && erc20.decodeFunctionData('transfer', sent.data)[0].toLowerCase() === to),
    setDeposit: (plur) => (depositPlur = plur),
    passTime: (ms) => (clockAhead += ms),
    // The held transfer's broadcast ends: 'rejected' (never sent) or 'sent'.
    endHeldTransfer: (outcome) => heldTransfer?.(outcome),
    heldTransfer: () => heldTransfer !== null,
    setWalletBzz: (plur) => (walletBzz = plur),
    makeUsable: () => (stamps = stamps.map((stamp) => ({ ...stamp, usable: true, propagating: false }))),
    settle: () => heldSettlement(),
  };
}

const phase = (w) => w.service.getState().operation?.phase;
const why = (w) => w.service.getState().operation?.error ?? null;

test('an approved buy: swap, allowance and batch pass; a second batch inside the write is refused; the settlement after the answer passes', async () => {
  let settlement;
  const w = await world({ onSettle: (reply) => (settlement = reply) });
  try {
    let extra;
    const buy = w.ant.buyStorage.getMockImplementation();
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      // After the batch was admitted: a second one would pay for storage nobody approved.
      extra = await w.send(
        CONTRACTS.POSTAGE,
        postage.encodeFunctionData('createBatch', [w.wallet.address, PER_CHUNK, 20, 16, '0x' + '22'.repeat(32), true])
      );
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)) && settlement !== undefined);
    expect([phase(w), why(w)]).toEqual(['done', null]);
    expect(w.asks).toHaveLength(1);
    expect(extra.error.code).toBe(-32003);
    expect(extra.error.message).toMatch(/The storage payment is above what was approved/);
    // Swap, allowance, batch, then the settlement deposit: four, the extra batch refused.
    expect(settlement.error).toBeUndefined();
    expect(w.broadcasts).toHaveLength(4);
    expect(w.deposit()).toBe(DEPOSIT);
  } finally {
    await w.done();
  }
});

// Codex round 38, finding 5: Setup open through the buy. Its watch reads
// the account after the swap and before the answer (the wallet now holds
// the swap's xBZZ, the same book still short by the deposit); the
// settlement goes out after the answer. That purchase's own effects never
// cost the settlement its one chance: the fourth broadcast passes, and the
// book is credited.
test("Setup open through a buy: an account read between the swap and the answer leaves the settlement its one chance", async () => {
  let settlement;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    const buy = w.ant.buyStorage.getMockImplementation();
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      await w.service.refresh({ withAccount: true, freshAccount: true });
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect([phase(w), why(w)]).toEqual(['done', null]);
    await w.settle();
    expect(settlement.error).toBeUndefined();
    expect(w.broadcasts).toHaveLength(4);
    expect(w.deposit()).toBe(DEPOSIT);
  } finally {
    await w.done();
  }
});

// Codex round 39: the first buy, no chequebook yet. The node deploys its
// book after the buy answers, sends the deposit inside the auto-deploy and
// tops it up on enabling it if still short, both before it says the book's
// address; no refill was ever approved. Exactly one deposit goes in, and a
// later read that sees the new book sends nothing more.
test('a first buy with no chequebook: the deposit goes into the book the node deploys after the answer, exactly once', async () => {
  let settlement;
  const w = await world({ firstRun: true, holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect([phase(w), why(w)]).toEqual(['done', null]);
    expect(w.asks[0].deposit).toBe(DEPOSIT.toString());
    // A read before the node says where its book is: still none.
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.book()).toBeNull();
    await w.settle();
    expect(settlement.error).toBeUndefined();
    expect(w.transfersTo(NEW_BOOK)).toHaveLength(1);
    expect(w.deposit()).toBe(DEPOSIT);
    // A later read sees the new book at its target: nothing more goes in.
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.book()).toBe(NEW_BOOK);
    expect(w.transfersTo(NEW_BOOK)).toHaveLength(1);
    expect(w.service.getState().operation.result.settlement).toBeUndefined();
  } finally {
    await w.done();
  }
});

// Codex round 39: an existing book, and the account read during the buy
// fails. The node sends the deposit right after the answer: it goes in,
// to the approved book, not lost while a read is awaited.
test('a buy on an existing book whose account read fails during the write: the deposit after the answer still goes in', async () => {
  let settlement;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    const buy = w.ant.buyStorage.getMockImplementation();
    const read = w.ant.getSettlementDeposit.getMockImplementation();
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      w.ant.getSettlementDeposit.mockImplementation(async () => fail(503, 'chain unavailable'));
      await w.service.refresh({ withAccount: true, freshAccount: true });
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect([phase(w), why(w)]).toEqual(['done', null]);
    await w.settle();
    expect(settlement.error).toBeUndefined();
    expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(1);
    expect(w.deposit()).toBe(DEPOSIT);
    w.ant.getSettlementDeposit.mockImplementation(read);
  } finally {
    await w.done();
  }
});

// Codex round 40: an existing book, and only its balance read fails during
// the write (the Nodes card's browsing credit), its address and policy still
// read. The read after the answer is held, so the node's one managed
// top-up comes first: it goes in, to the approved book.
test("a buy on an existing book whose balance read alone fails during the write: the node's one top-up after the answer goes in", async () => {
  let settlement;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    const buy = w.ant.buyStorage.getMockImplementation();
    const list = w.ant.getStamps.getMockImplementation();
    let releaseList = null;
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      await require('./node-read-boundary').over({ getChequebookBalance: async () => fail(502, 'rpc: error sending request'), currentNodeUrl: () => 'http://127.0.0.1:1633' }).getChequebookBalance();
      // Every list read from here waits: the probe a held settlement asks for too.
      w.ant.getStamps.mockImplementation(() => new Promise((resolve) => {
        const previous = releaseList;
        releaseList = () => {
          previous?.();
          resolve(list());
        };
      }));
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['confirming', 'done', 'failed'].includes(phase(w)));
    expect(why(w)).toBeNull();
    await w.settle();
    expect(settlement.error).toBeUndefined();
    expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(1);
    expect(w.deposit()).toBe(DEPOSIT);
    w.ant.getStamps.mockImplementation(list);
    releaseList?.();
  } finally {
    await w.done();
  }
});

// Codex round 41: during the buy, the account read fails (the book's policy
// unknown); then the Nodes card reads the same book's address and a total
// still short of the target. Every list read after the answer is held, so
// the node's one managed top-up comes first. It goes in once, within what
// is due. A full total, and another book's address, are the controls.
test.each([
  ['a total still short: the top-up goes in once', '0', CHEQUEBOOK, true],
  ['a full total: nothing is due, nothing goes in', DEPOSIT.toString(), CHEQUEBOOK, false],
  ['another book\'s address: nothing goes in', '0', '0x' + 'cd'.repeat(20), false],
])('a buy whose account read fails, then whose book reads, during the write: %s', async (_label, total, address, credited) => {
  let settlement;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    const buy = w.ant.buyStorage.getMockImplementation();
    const list = w.ant.getStamps.getMockImplementation();
    const read = w.ant.getSettlementDeposit.getMockImplementation();
    let releaseLists = null;
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      w.ant.getSettlementDeposit.mockImplementation(async () => fail(503, 'chain unavailable'));
      await w.service.refresh({ withAccount: true, freshAccount: true });
      const nodes = require('./node-read-boundary').over({
        getChequebookAddress: async () => ({ ok: true, status: 200, data: { chequebookAddress: address }, message: null }),
        getChequebookBalance: async () => ({ ok: true, status: 200, data: { totalBalance: total, availableBalance: total }, message: null }),
        currentNodeUrl: () => 'http://127.0.0.1:1633',
      });
      await nodes.getChequebookAddress();
      await nodes.getChequebookBalance();
      w.ant.getStamps.mockImplementation(() => new Promise((resolve) => {
        const previous = releaseLists;
        releaseLists = () => {
          previous?.();
          resolve(list());
        };
      }));
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['confirming', 'done', 'failed'].includes(phase(w)));
    expect(why(w)).toBeNull();
    await w.settle();
    if (credited) {
      expect(settlement.error).toBeUndefined();
      expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(1);
      expect(w.deposit()).toBe(DEPOSIT);
    } else {
      expect(settlement.error).toBeDefined();
      expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(0);
      expect(w.deposit()).toBe(0n);
    }
    w.ant.getSettlementDeposit.mockImplementation(read);
    w.ant.getStamps.mockImplementation(list);
    releaseLists?.();
  } finally {
    await w.done();
  }
});

// Codex round 42: the approval card is open on book A; the account watch
// fails meanwhile (A's policy and total unknown); then it is approved, the
// final read finds A again, and only A's total fails during the write.
// Every list after the answer is held through the node's one transfer. Both
// budgets name A, and the transfer goes in once.
test("a card approved while a failed watch left its book unknown: both budgets name the book, and its one top-up goes in", async () => {
  let settlement;
  let approveCard = null;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply), approve: () => new Promise((resolve) => (approveCard = resolve)) });
  try {
    const opened = jest.spyOn(w.policy, 'open');
    const settling = jest.spyOn(w.policy, 'openSettlement');
    const read = w.ant.getSettlementDeposit.getMockImplementation();
    const list = w.ant.getStamps.getMockImplementation();
    const buy = w.ant.buyStorage.getMockImplementation();
    let releaseLists = null;
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      await require('./node-read-boundary').over({ getChequebookBalance: async () => fail(502, 'rpc: error sending request'), currentNodeUrl: () => 'http://127.0.0.1:1633' }).getChequebookBalance();
      w.ant.getStamps.mockImplementation(() => new Promise((resolve) => {
        const previous = releaseLists;
        releaseLists = () => {
          previous?.();
          resolve(list());
        };
      }));
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => approveCard !== null);
    // The watch fails while the card is open.
    w.ant.getSettlementDeposit.mockImplementation(async () => fail(503, 'chain unavailable'));
    await w.service.refresh({ withAccount: true, freshAccount: true });
    // Approved; the final read finds A again.
    w.ant.getSettlementDeposit.mockImplementation(read);
    approveCard({ approved: true });
    await until(() => ['confirming', 'done', 'failed'].includes(phase(w)));
    expect(why(w)).toBeNull();
    expect(opened.mock.calls[0][1]).toMatchObject({ chequebook: CHEQUEBOOK });
    await w.settle();
    expect(settling.mock.calls[0]?.[1]).toMatchObject({ chequebook: CHEQUEBOOK });
    expect(settlement.error).toBeUndefined();
    expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(1);
    expect(w.deposit()).toBe(DEPOSIT);
    w.ant.getStamps.mockImplementation(list);
    releaseLists?.();
  } finally {
    await w.done();
  }
});

// Codex round 43: a good account read of book A, then a fresh refresh that
// fails before the buy is armed (A's address unknown); the endpoint is
// back by the price. The buy reads A again before it asks, so both budgets
// name A; only A's total fails during the write, every list after the
// answer is held, and the node's one transfer goes in once.
test("a buy armed after a failed watch reads its book first: both budgets name it, and its one top-up goes in", async () => {
  let settlement;
  const w = await world({ holdSettlement: true, onSettle: (reply) => (settlement = reply) });
  try {
    const opened = jest.spyOn(w.policy, 'open');
    const settling = jest.spyOn(w.policy, 'openSettlement');
    const read = w.ant.getSettlementDeposit.getMockImplementation();
    const list = w.ant.getStamps.getMockImplementation();
    const buy = w.ant.buyStorage.getMockImplementation();
    await w.service.refresh({ withAccount: true, freshAccount: true });
    w.ant.getSettlementDeposit.mockImplementation(async () => fail(503, 'chain unavailable'));
    await w.service.refresh({ withAccount: true, freshAccount: true });
    w.ant.getSettlementDeposit.mockImplementation(read);
    let releaseLists = null;
    w.ant.buyStorage.mockImplementationOnce(async (args) => {
      const answer = await buy(args);
      await require('./node-read-boundary').over({ getChequebookBalance: async () => fail(502, 'rpc: error sending request'), currentNodeUrl: () => 'http://127.0.0.1:1633' }).getChequebookBalance();
      w.ant.getStamps.mockImplementation(() => new Promise((resolve) => {
        const previous = releaseLists;
        releaseLists = () => {
          previous?.();
          resolve(list());
        };
      }));
      return answer;
    });
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['confirming', 'done', 'failed'].includes(phase(w)));
    expect(why(w)).toBeNull();
    expect(opened.mock.calls[0][1]).toMatchObject({ chequebook: CHEQUEBOOK });
    await w.settle();
    expect(settling.mock.calls[0]?.[1]).toMatchObject({ chequebook: CHEQUEBOOK });
    expect(settlement.error).toBeUndefined();
    expect(w.transfersTo(CHEQUEBOOK)).toHaveLength(1);
    expect(w.deposit()).toBe(DEPOSIT);
    w.ant.getStamps.mockImplementation(list);
    releaseLists?.();
  } finally {
    await w.done();
  }
});

test('an approved extension tops up the batch at its depth; another batch is refused', async () => {
  const w = await world();
  try {
    let answer;
    w.ant.extendStorage.mockImplementationOnce(async (args) => {
      // While the write runs: another batch's top-up is not the one approved.
      const other = await w.send(CONTRACTS.POSTAGE, postage.encodeFunctionData('topUp', ['0x' + 'ef'.repeat(32), PER_CHUNK]));
      answer = other;
      const cost = PER_CHUNK * 2n ** 20n;
      return (
        (await w.steps([
          ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost]), BigInt(args.maxXdaiWei)],
          ['authorise payment', CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, cost])],
          ['top up batch', CONTRACTS.POSTAGE, postage.encodeFunctionData('topUp', ['0x' + args.batchId, PER_CHUNK])],
        ])) || ok({ batchID: args.batchId })
      );
    });
    w.service.arm({ kind: 'extend', batchId: BATCH, days: 30 }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(answer.error.message).toMatch(/Not the storage that was approved/);
    expect(phase(w)).toBe('done');
  } finally {
    await w.done();
  }
});

test('a chosen top-up deposits its amount once; a refill beside it, with refills off, is refused', async () => {
  const w = await world();
  try {
    let refill;
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
      // Ant's own refill while the write waits for its lock: a different amount, refills off.
      refill = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, 1_000n]));
      const own = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)]));
      return own.error ? fail(502, `deposit into chequebook: deposit transfer: ${own.error.message}`) : ok({ deposit: true });
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(refill.error.message).toMatch(/Not the deposit that was approved/);
    expect(phase(w)).toBe('done');
    expect(w.broadcasts).toHaveLength(1);
  } finally {
    await w.done();
  }
});

test('a transfer the chain rejects is not counted, and the top-up is never reported added', async () => {
  const w = await world({ rejectTransfers: true });
  try {
    let spentAtFailure;
    const topUp = w.ant.topUpSettlementDeposit.getMockImplementation();
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      const answer = await topUp(args);
      spentAtFailure = w.policy.spent(w.service.getState().operation.id);
      return answer;
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.router.broadcastRawTransaction).toHaveBeenCalledTimes(1);
    expect(spentAtFailure.depositPlur).toBe(0n);
    expect(phase(w)).toBe('failed');
    expect(why(w)).not.toMatch(/Added|couldn't confirm/);
    expect(w.broadcasts).toHaveLength(0);
  } finally {
    await w.done();
  }
});

test("a transfer whose broadcast is uncertain stays open even when the book then grows by the amount from elsewhere, across a restart (round 19)", async () => {
  const w = await world({ uncertainTransfers: true, transfersPending: true });
  try {
    w.setWalletBzz(DEPOSIT * 10n);
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      const reply = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(args.amountPlur)]));
      // Another transfer credits the book by the same amount meanwhile.
      w.setDeposit(BigInt(args.amountPlur));
      return fail(502, `deposit into chequebook: deposit transfer: ${reply.error.message}`);
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.pendingStore.load()).toEqual([expect.objectContaining({ state: 'open', uncertain: true, hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) })]);
    expect(w.service.getState().payments.open).toHaveLength(1);
    const asked = w.asks.length;
    expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: false, blocked: true });
    expect(w.asks).toHaveLength(asked);
    // Freedom starts again: still open.
    w.restartFreedom();
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.service.getState().payments.open).toHaveLength(1);
    expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: false, blocked: true });
  } finally {
    await w.done();
  }
});

test.each([
  ['the node stops', 'stop'],
  ['Freedom quits and starts again', 'quit'],
])("a transfer whose broadcast is uncertain stays open when %s before Ant answers, and an unrelated credit doesn't settle it (round 20)", async (_label, how) => {
  const w = await world({ uncertainTransfers: true, transfersPending: true });
  try {
    w.setWalletBzz(DEPOSIT * 10n);
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(args.amountPlur)]));
      if (how === 'stop') w.setStatus('stopped');
      else w.restartFreedom();
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    const first = w.service;
    first.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => w.pendingStore.load().length === 1);
    // The first handler is through before the store is read: its write has
    // answered, and (a stop) its operation has ended; a quit's disposed
    // service records nothing more.
    await w.ant.topUpSettlementDeposit.mock.results[0].value;
    if (how === 'stop') {
      await until(() => first.getState().operation?.phase !== 'executing');
      // The refresh its failure started while the node was stopped has
      // answered too, so the reads below are the running node's.
      await first.refresh();
      w.setStatus('running');
    }
    expect(w.pendingStore.load()).toEqual([expect.objectContaining({ state: 'open', uncertain: true })]);
    // Another transfer credits the book by the same amount.
    w.setDeposit(100_000_000_000_000n);
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.service.getState().payments.open).toHaveLength(1);
    const asked = w.asks.length;
    expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: false, blocked: true });
    expect(w.asks).toHaveLength(asked);
  } finally {
    await w.done();
  }
});

test('a transfer the chain took for certain, its answer lost and no receipt yet: the credit read settles nothing; its receipt does, on the payment list, and the outcome stays as its answer left it (round 24)', async () => {
  let pending = true;
  const w = await world({ transfersPending: () => pending });
  try {
    w.setWalletBzz(DEPOSIT * 10n);
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      const reply = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(args.amountPlur)]));
      expect(reply.error).toBeUndefined();
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(w.pendingStore.load()).toEqual([expect.objectContaining({ state: 'open', uncertain: false })]);
    // The transfer lands: the next read shows it, which settles nothing.
    w.setDeposit(100_000_000_000_000n);
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.service.getState().payments.open).toHaveLength(1);
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // Its verified receipt does, at the next lookup its backoff allows.
    pending = false;
    w.passTime(60_000);
    await w.service.refresh({ withAccount: true });
    await until(() => w.pendingStore.load()[0]?.state === 'landed');
    expect(w.service.getState().payments.settled).toEqual([expect.objectContaining({ kind: 'deposit', outcome: 'landed' })]);
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  } finally {
    await w.done();
  }
});

test('a transfer whose broadcast the bridge cuts short (its close while the chain has it) stays open: an unrelated credit settles nothing (round 21)', async () => {
  const w = await world({ deferTransfers: true, transfersPending: true });
  try {
    w.setWalletBzz(DEPOSIT * 10n);
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      const before = w.router.broadcastRawTransaction.mock.calls.length;
      const sending = w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(args.amountPlur)])).catch(() => null);
      await until(() => w.router.broadcastRawTransaction.mock.calls.length > before);
      // Ant stops: main closes the bridge, aborting the broadcast in flight.
      await w.bridge.close();
      await sending;
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.pendingStore.load()).toEqual([expect.objectContaining({ state: 'open', uncertain: true })]);
    // Another transfer credits the book by the same amount.
    w.setDeposit(100_000_000_000_000n);
    await w.service.refresh({ withAccount: true, freshAccount: true });
    expect(w.service.getState().payments.open).toHaveLength(1);
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed' });
    const asked = w.asks.length;
    expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: false, blocked: true });
    expect(w.asks).toHaveLength(asked);
  } finally {
    await w.done();
  }
});

test('a transfer whose broadcast is uncertain stays counted, and the top-up is reported unconfirmed, not added', async () => {
  const w = await world({ uncertainTransfers: true });
  try {
    let spentAtFailure;
    const topUp = w.ant.topUpSettlementDeposit.getMockImplementation();
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
      const reply = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(args.amountPlur)]));
      spentAtFailure = w.policy.spent(w.service.getState().operation.id);
      return reply.error ? fail(502, `deposit into chequebook: deposit transfer: ${reply.error.message}`) : topUp(args);
    });
    w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(spentAtFailure.depositPlur).toBe(100_000_000_000_000n);
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(why(w)).toBe('Topping up the deposit stopped at the "deposit transfer" step: your node couldn\'t confirm whether it sent the transaction. A payment for this purchase may have gone out.');
  } finally {
    await w.done();
  }
});

test('an equal 0.001 xBZZ refill admitted under the weekly limit before the top-up, then a reverted top-up: unconfirmed, never added', async () => {
  const w = await world({ refillCap: { capPlur: DEPOSIT, windowSeconds: 7 * 24 * 3600 } });
  try {
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
      // Ant's own refill was admitted under the limit before this write's
      // budget opened; the refill lands, this manual transfer reverts on
      // chain (its receipt 0x0 whenever it is read).
      w.revertNext();
      const own = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)]));
      expect(own.error).toBeUndefined();
      return fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0');
    });
    const refill = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
    expect(refill.error).toBeUndefined();
    w.service.arm({ kind: 'deposit', amountPlur: DEPOSIT.toString() }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(phase(w)).toBe('failed');
    expect(why(w)).not.toMatch(/Added/);
  } finally {
    await w.done();
  }
});

test("Ant's own refill with no purchase open: within the weekly limit it goes out, beyond it it doesn't", async () => {
  const w = await world({ refillCap: { capPlur: DEPOSIT, windowSeconds: 7 * 24 * 3600 } });
  try {
    const first = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
    expect(first.error).toBeUndefined();
    const second = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, 1n]));
    expect(second.error.message).toMatch(/refill cap/);
    expect(w.refillLog()).toHaveLength(1);
  } finally {
    await w.done();
  }
});

describe('a finished buy\'s settlement (round 6 on #1565)', () => {
  const buyAndFinish = async (w) => {
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => phase(w) === 'done');
  };

  test('after a node stop and start, the startup transfer can\'t use the finished buy\'s approval (refills off)', async () => {
    const w = await world({ holdSettlement: true });
    try {
      await buyAndFinish(w);
      w.setStatus('stopped');
      w.setStatus('running');
      // The new run's startup refill of the same amount: refused, refills are off.
      const startup = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
      expect(startup.error.code).toBe(-32003);
      expect(startup.error.message).toMatch(/No refill was approved/);
    } finally {
      await w.done();
    }
  });

  test('the uninterrupted run settles, even after the result is dismissed and another purchase is armed', async () => {
    const w = await world({ holdSettlement: true });
    try {
      await buyAndFinish(w);
      const id = w.service.getState().operation.id;
      w.service.dismiss(id);
      expect(w.service.getState().operation).toBeNull();
      // Another purchase waits in the panel meanwhile.
      // Priced on the wallet as it is now: no xDAI, and the xBZZ the first buy
      // left over (round 37: its reads all agree on one wallet).
      const leftover = BigInt((await w.ant.getSettlementDeposit()).data.walletBzzPlur);
      const base = (await w.ant.getStorageQuote()).data;
      const unfunded = { ...base, walletBzzPlur: leftover.toString(), bzzToAcquirePlur: (BigInt(base.bzzToAcquirePlur) - leftover).toString(), walletXdaiWei: '0', xdaiToSendWei: (SWAP + RESERVE).toString(), sufficientFunds: false };
      w.ant.getStorageQuote.mockResolvedValue(ok(unfunded));
      // The deposit read of that wallet, empty of xDAI too (round 37).
      const book = w.ant.getSettlementDeposit.getMockImplementation();
      w.ant.getSettlementDeposit.mockImplementation(async (...args) => ok({ ...(await book(...args)).data, walletXdaiWei: '0' }));
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'awaiting-funds');
      const settled = await w.settle();
      expect(settled.error).toBeUndefined();
      // Settled once: nothing more is approved for it.
      const again = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
      expect(again.error.code).toBe(-32003);
    } finally {
      await w.done();
    }
  });
});

test('a batch payment whose broadcast is uncertain is reported uncertain, never a definite failure (round 6)', async () => {
  const w = await world({ uncertainBatches: true });
  try {
    w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  } finally {
    await w.done();
  }
});

test('a refill on its way when a top-up was chosen, then the top-up\'s own send uncertain: the grown book is not taken as added (round 6)', async () => {
  const w = await world({ refillCap: { capPlur: DEPOSIT, windowSeconds: 7 * 24 * 3600 }, uncertainTransfers: false });
  try {
    // Ant's refill is admitted under the limit, then a moment passes before the top-up is chosen.
    const refill = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
    expect(refill.error).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 15));
    w.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
      // The refill lands (the empty book grows by it); the top-up's own transfer goes out uncertainly.
      w.setDeposit(DEPOSIT);
      w.router.broadcastRawTransaction.mockImplementationOnce(async (_chain, raw) => ({ result: require('ethers').Transaction.from(raw).hash, source: 'direct', outcome: 'uncertain' }));
      const own = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)]));
      return fail(502, `deposit into chequebook: deposit transfer: ${own.error.message}`);
    });
    w.service.arm({ kind: 'deposit', amountPlur: DEPOSIT.toString() }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(why(w)).not.toMatch(/Added/);
  } finally {
    await w.done();
  }
});

describe('round 7 on #1565', () => {
  const transfer = (amount = DEPOSIT) => erc20.encodeFunctionData('transfer', [CHEQUEBOOK, amount]);

  test('a restart while the batch propagates ends the old approval; so does one after it turns usable on the new node', async () => {
    for (const usableAfterRestart of [false, true]) {
      const w = await world({ holdSettlement: true, propagating: true });
      try {
        w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
        await until(() => phase(w) === 'confirming');
        w.setStatus('stopped');
        w.setStatus('running');
        if (usableAfterRestart) {
          w.makeUsable();
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        const startup = await w.send(CONTRACTS.BZZ, transfer());
        expect(startup.error.code).toBe(-32003);
      } finally {
        await w.done();
      }
    }
  });

  test('uninterrupted, the buy settles while its batch still propagates', async () => {
    const w = await world({ holdSettlement: true, propagating: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'confirming');
      const settled = await w.settle();
      expect(settled.error).toBeUndefined();
    } finally {
      await w.done();
    }
  });

  test('a settlement broadcast that fails after the settlement was retired gives nothing back: the same transfer is refused', async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      // The settlement's broadcast is held, then the node stops, then it ends unsent.
      let finish;
      w.router.broadcastRawTransaction.mockImplementationOnce(() => new Promise((resolve, reject) => (finish = () => reject(Object.assign(new Error('not sent'), { outcome: 'not_sent' })))));
      const pending = w.send(CONTRACTS.BZZ, transfer());
      await until(() => typeof finish === 'function');
      w.setStatus('stopped');
      finish();
      const failed = await pending;
      expect(failed.error).toBeDefined();
      w.setStatus('running');
      const again = await w.send(CONTRACTS.BZZ, transfer());
      expect(again.error.code).toBe(-32003);
    } finally {
      await w.done();
    }
  });

  test('a refused settlement broadcast before retirement still gives its room back', async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      w.router.broadcastRawTransaction.mockImplementationOnce(async () => {
        throw Object.assign(new Error('nonce too low'), { code: -32000, outcome: 'rejected' });
      });
      const refused = await w.send(CONTRACTS.BZZ, transfer());
      expect(refused.error).toBeDefined();
      const retry = await w.send(CONTRACTS.BZZ, transfer());
      expect(retry.error).toBeUndefined();
    } finally {
      await w.done();
    }
  });

  test('an uncertain batch payment with an unchanged list says to restart the node before buying again; an unrelated new batch is not taken as it', async () => {
    for (const unrelated of [false, true]) {
      const w = await world({ uncertainBatches: true });
      try {
        if (unrelated) {
          // Background discovery registers another batch, of another depth, meanwhile.
          const list = w.ant.getStamps.getMockImplementation();
          let calls = 0;
          w.ant.getStamps.mockImplementation(async () => {
            calls += 1;
            const res = await list();
            return calls > 1 ? ok({ stamps: [...res.data.stamps, { batchID: 'ee'.repeat(32), usable: true, depth: 22, amount: '1' }] }) : res;
          });
        }
        w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
        await until(() => ['done', 'failed'].includes(phase(w)));
        expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
        expect(why(w)).toMatch(/A restart makes the node look again for storage it owns/);
      } finally {
        await w.done();
      }
    }
  });

  test('a target top-up sent only uncertainly is told to check the deposit, not the storage', async () => {
    const w = await world({ uncertainTransfers: true });
    try {
      w.ant.topUpSettlementDeposit.mockImplementationOnce(async () => {
        const own = await w.send(CONTRACTS.BZZ, transfer());
        return fail(502, `deposit into chequebook: deposit transfer: ${own.error.message}`);
      });
      w.ant.getSettlementDeposit.mockImplementation(async () =>
        ok({ chequebook: CHEQUEBOOK, managed: true, depositPlur: '0', targetPlur: DEPOSIT.toString(), shortfallPlur: DEPOSIT.toString(), needsTopUp: true, walletAddress: w.wallet.address, walletBzzPlur: DEPOSIT.toString(), walletXdaiWei: RESERVE.toString(), bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: RESERVE.toString(), xdaiRequiredWei: RESERVE.toString(), xdaiToSendWei: '0', sufficientFunds: true })
      );
      w.service.arm({ kind: 'deposit' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      // The result carries its own transfer, from the real bridge: hash,
      // account and state, whatever the list for the account read now
      // (round 27).
      expect(w.service.getState().operation.transactions).toEqual([
        { kind: 'deposit', amount: DEPOSIT.toString(), hash: expect.stringMatching(/^0x[0-9a-f]{64}$/), wallet: w.wallet.address.toLowerCase(), chequebook: CHEQUEBOOK.toLowerCase(), sent: false, state: 'waiting', elsewhere: null },
      ]);
      expect(why(w)).not.toMatch(/restart/i);
      // No balance settles the open top-up, neither a small unrelated credit
      // nor the full shortfall: only its verified receipt would (round 14).
      const book = (depositPlur) =>
        ok({ chequebook: CHEQUEBOOK, managed: true, depositPlur, targetPlur: DEPOSIT.toString(), shortfallPlur: (DEPOSIT - BigInt(depositPlur)).toString(), needsTopUp: BigInt(depositPlur) < DEPOSIT, walletAddress: w.wallet.address, walletBzzPlur: DEPOSIT.toString(), walletXdaiWei: RESERVE.toString(), bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: RESERVE.toString(), xdaiRequiredWei: RESERVE.toString(), xdaiToSendWei: '0', sufficientFunds: true });
      for (const credited of ['100', DEPOSIT.toString()]) {
        w.ant.getSettlementDeposit.mockImplementation(async () => book(credited));
        await w.service.refresh({ withAccount: true, freshAccount: true });
        expect(w.service.getState().payments.open).toHaveLength(1);
      }
    } finally {
      await w.done();
    }
  });

  test('the buy swaps for the xBZZ it needs; the extension swaps for its own; a mined revert with a growing book is still a failure', async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => ['done', 'failed', 'confirming'].includes(phase(w)));
      const swap = w.broadcasts[0];
      const [, minimum] = helper.decodeFunctionData('swapXdaiForBzz', swap.data);
      expect(minimum).toBe(PER_CHUNK * 2n ** 20n + DEPOSIT);
    } finally {
      await w.done();
    }
    const x = await world();
    try {
      x.service.arm({ kind: 'extend', batchId: BATCH, days: 30 }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(x)));
      expect(phase(x)).toBe('done');
      expect(x.broadcasts.map((tx) => tx.data.slice(0, 10))).toEqual([
        helper.getFunction('swapXdaiForBzz').selector,
        erc20.getFunction('approve').selector,
        postage.getFunction('topUp').selector,
      ]);
    } finally {
      await x.done();
    }
    const r = await world();
    try {
      r.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
        // Reverted on chain: its verified receipt says 0x0 whenever it is read.
        r.revertNext();
        await r.send(CONTRACTS.BZZ, transfer(BigInt(amountPlur)));
        // The book grows anyway (something else landed), but the transfer itself reverted.
        r.setDeposit(BigInt(amountPlur) * 2n);
        return fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0');
      });
      r.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(r)));
      // A failure: its transfer went out (and reverted), so it may have paid a fee (round 24).
      expect(r.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    } finally {
      await r.done();
    }
  });

  test('no settlement is made after shutdown', async () => {
    const w = await world({ holdSettlement: true });
    try {
      let answer;
      const buy = w.ant.buyStorage.getMockImplementation();
      w.ant.buyStorage.mockImplementationOnce((args) => new Promise((resolve) => (answer = () => resolve(buy(args)))));
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => typeof answer === 'function');
      w.service.dispose();
      answer();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const transferAfter = await w.send(CONTRACTS.BZZ, transfer());
      expect(transferAfter.error.code).toBe(-32003);
    } finally {
      await w.done();
    }
  });
});

describe('round 8 on #1565', () => {
  const transfer = (amount = DEPOSIT) => erc20.encodeFunctionData('transfer', [CHEQUEBOOK, amount]);

  test('a missed health check between the swap and the allowance on the same process: the purchase goes through once', async () => {
    const w = await world({ holdSettlement: true });
    try {
      const buy = w.ant.buyStorage.getMockImplementation();
      w.ant.buyStorage.mockImplementationOnce(async (args) => {
        const cost = BigInt(args.amountPerChunk) * 2n ** BigInt(args.depth);
        const swapped = await w.send(CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost + DEPOSIT]), BigInt(args.maxXdaiWei));
        expect(swapped.error).toBeUndefined();
        // One missed health check, then back, on the same process.
        w.setStatus('error');
        w.setStatus('running');
        const rest = await w.steps([
          ['authorise payment', CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, cost])],
          ['buy storage', CONTRACTS.POSTAGE, postage.encodeFunctionData('createBatch', [w.wallet.address, BigInt(args.amountPerChunk), args.depth, 16, '0x' + '11'.repeat(32), args.immutable])],
        ]);
        if (rest) return rest;
        w.stamps().push({ batchID: 'cd'.repeat(32), usable: true, depth: args.depth, amount: args.amountPerChunk });
        return { ok: true, status: 201, data: { batchID: 'cd'.repeat(32) }, message: null };
      });
      void buy;
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect([phase(w), why(w)]).toEqual(['done', null]);
      expect(w.broadcasts).toHaveLength(3);
      expect(w.ant.buyStorage).toHaveBeenCalledTimes(1);
    } finally {
      await w.done();
    }
  });

  test('an accepted batch payment whose receipt read fails is uncertain with the payment warning; a refused one is a definite failure', async () => {
    for (const accepted of [true, false]) {
      const w = await world({ holdSettlement: true });
      try {
        if (!accepted) {
          const original = w.router.broadcastRawTransaction.getMockImplementation();
          w.router.broadcastRawTransaction.mockImplementation(async (chain, raw) => {
            const tx = require('ethers').Transaction.from(raw);
            if (tx.data.startsWith(postage.getFunction('createBatch').selector)) throw Object.assign(new Error('nonce too low'), { code: -32000, outcome: 'rejected' });
            return original(chain, raw);
          });
        }
        const buy = w.ant.buyStorage.getMockImplementation();
        w.ant.buyStorage.mockImplementationOnce(async (args) => {
          const answer = await buy(args);
          if (!answer.ok) return answer;
          // The batch payment went out, but its receipt read failed: Ant registers nothing.
          w.stamps().pop();
          return fail(502, 'buy storage: rpc: Chain request failed: all sources down');
        });
        w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
        await until(() => ['done', 'failed'].includes(phase(w)));
        // Its swap and allowance went out before either way: "may have gone
        // out" (round 24). The words tell an accepted payment's lost receipt
        // from a refused send.
        expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
        if (accepted) {
          expect(why(w)).toMatch(/A restart makes the node look again for storage it owns/);
          expect(why(w)).not.toMatch(/in a minute/);
        } else {
          expect(why(w)).toMatch(/your node reports the RPC refused the transaction/);
          expect(why(w)).not.toMatch(/restart/i);
        }
      } finally {
        await w.done();
      }
    }
  });

  test('an accepted swap whose receipt read fails is uncertain, with the wallet check; a refused swap, or the same error with no swap sent, is a definite failure (rounds 13–15)', async () => {
    for (const accepted of [true, false, 'unsent']) {
      const w = await world({ holdSettlement: true });
      try {
        if (accepted === false) {
          const original = w.router.broadcastRawTransaction.getMockImplementation();
          w.router.broadcastRawTransaction.mockImplementation(async (chain, raw) => {
            const tx = require('ethers').Transaction.from(raw);
            if (tx.data.startsWith(helper.getFunction('swapXdaiForBzz').selector)) throw Object.assign(new Error('nonce too low'), { code: -32000, outcome: 'rejected' });
            return original(chain, raw);
          });
        }
        w.ant.buyStorage.mockImplementationOnce(async ({ depth, amountPerChunk, maxXdaiWei }) => {
          const cost = BigInt(amountPerChunk) * 2n ** BigInt(depth);
          // 'unsent': the same error text, but no swap went through the bridge.
          const refused =
            accepted === 'unsent'
              ? null
              : await w.steps([
                  ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost + DEPOSIT]), BigInt(maxXdaiWei)],
                ]);
          // Sent through the bridge, then its receipt lookups failed past
          // the bridge's grace window (ant-chain-bridge.test.js, #614): Ant
          // stops on the JSON-RPC error.
          return refused || fail(502, 'swap xDAI for xBZZ: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
        });
        w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
        await until(() => ['done', 'failed'].includes(phase(w)));
        if (accepted === true) {
          // One outcome, whatever the swap's receipt says by the time it is
          // read: the payment list says that (round 24).
          expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
          expect(why(w)).toBe('Buying storage stopped at the "swap xDAI for xBZZ" step: your node reported an error. A payment for this purchase may have gone out.');
        } else {
          expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
        }
        expect(w.ant.buyStorage).toHaveBeenCalledTimes(1);
      } finally {
        await w.done();
      }
    }
  });

  test("a swap the bridge let out, then Ant's answer lost, stays open and stops that wallet's next swap (round 15)", async () => {
    const w = await world({ holdSettlement: true, swapsPending: true });
    try {
      w.ant.buyStorage.mockImplementationOnce(async ({ depth, amountPerChunk, maxXdaiWei }) => {
        const cost = BigInt(amountPerChunk) * 2n ** BigInt(depth);
        await w.steps([
          ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost + DEPOSIT]), BigInt(maxXdaiWei)],
        ]);
        // The connection drops mid-answer (ant-storage-api.js): no step, no message.
        return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
      });
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      await until(() => w.service.getState().payments.open.some((payment) => payment.kind === 'swap'));
      // Mined balances unchanged: another buy that needs a swap waits, unasked.
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'failed' && /waiting for confirmation/.test(why(w) || ''));
      expect(w.asks).toHaveLength(1);
      expect(w.ant.buyStorage).toHaveBeenCalledTimes(1);
    } finally {
      await w.done();
    }
  });

  test.each([
    ['the node stops', 'stop'],
    ['Freedom quits and starts again', 'quit'],
  ])("a swap the bridge let out is kept from that moment: %s during the receipt wait, and it stays open (round 17)", async (_label, how) => {
    const w = await world({ holdSettlement: true, swapsPending: true });
    try {
      let swapHash = null;
      let atBefore = null;
      w.ant.buyStorage.mockImplementationOnce(async ({ depth, amountPerChunk, maxXdaiWei }) => {
        const cost = BigInt(amountPerChunk) * 2n ** BigInt(depth);
        await w.steps([
          ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost + DEPOSIT]), BigInt(maxXdaiWei)],
        ]);
        swapHash = w.broadcasts.at(-1).hash;
        // Kept already, before anything is interrupted: its first time.
        atBefore = w.pendingSwapStore.load()[0]?.at ?? null;
        // Ant waits for the receipt; meanwhile the node stops, or Freedom quits.
        if (how === 'stop') w.setStatus('stopped');
        else w.restartFreedom();
        return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
      });
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => swapHash !== null);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (how === 'stop') w.setStatus('running');
      // The record has the swap's own hash and its first time.
      // Its xDAI as the bridge saw it, and told sent.
      expect(w.pendingSwapStore.load()).toEqual([expect.objectContaining({ hash: swapHash, state: 'open', amountWei: expect.stringMatching(/^[1-9]\d*$/), at: expect.any(Number) })]);
      const at = w.pendingSwapStore.load()[0].at;
      // Not started afresh by the interruption or the answer.
      expect(at).toBe(atBefore);
      // No budget left that could spend.
      expect(w.policy.state().filter((budget) => budget.spent.swapXdaiWei > 0n)).toEqual([]);
      // The same wallet, its balances unchanged: another buy needing a swap is held, unasked and unsent.
      await w.service.refresh({ withAccount: true, freshAccount: true });
      expect(w.service.getState().payments.open).toEqual([expect.objectContaining({ kind: 'swap', hash: swapHash, at })]);
      const asked = w.asks.length;
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'failed' && /waiting for confirmation/.test(why(w) || ''));
      expect(w.asks).toHaveLength(asked);
      expect(w.ant.buyStorage).toHaveBeenCalledTimes(1);
    } finally {
      await w.done();
    }
  });

  test.each([
    ['the node stops', 'stop'],
    ['Freedom quits and starts again', 'quit'],
  ])("a top-up's transfer the bridge let out is kept from that moment: %s before Ant answers, and it stays open (round 18)", async (_label, how) => {
    const w = await world({ transfersPending: true });
    try {
      w.setWalletBzz(DEPOSIT * 10n);
      let atBefore = null;
      let transferHash = null;
      w.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
        await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)]));
        transferHash = w.broadcasts.at(-1).hash;
        atBefore = w.pendingStore.load()[0]?.at ?? null;
        if (how === 'stop') w.setStatus('stopped');
        else w.restartFreedom();
        return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
      });
      w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => atBefore !== null);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (how === 'stop') w.setStatus('running');
      expect(w.pendingStore.load()).toEqual([expect.objectContaining({ chequebook: CHEQUEBOOK.toLowerCase(), amountPlur: '100000000000000', at: atBefore, hash: transferHash })]);
      // A fresh read, the book unchanged: the top-up is listed, and another waits, unasked.
      await w.service.refresh({ withAccount: true, freshAccount: true });
      expect(w.service.getState().payments.open).toEqual([expect.objectContaining({ kind: 'deposit', hash: transferHash })]);
      const asked = w.asks.length;
      expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: false, blocked: true, error: expect.stringMatching(/waiting for confirmation/) });
      expect(w.asks).toHaveLength(asked);
      expect(w.ant.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    } finally {
      await w.done();
    }
  });

  // Codex round 48: a buy done, its settlement approved and held (Ant's hook
  // waits for the wallet's lock); a funded extension of another batch is
  // approved and its write begins; the buy's transfer comes inside it. The
  // extension has no deposit to pay it with: the live settlement covering
  // it pays it, once, and only the settlement is charged.
  test("a buy's settlement transfer inside a later extension's write goes against the settlement, once", async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      const buyId = w.service.getState().operation.id;
      w.service.dismiss(buyId);
      const extend = w.ant.extendStorage.getMockImplementation();
      let settled = null;
      let extensionId = null;
      w.ant.extendStorage.mockImplementationOnce(async (args) => {
        extensionId = w.service.getState().operation.id;
        settled = await w.settle();
        return extend(args);
      });
      w.service.arm({ kind: 'extend', batchId: BATCH, days: 30 }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(settled.error).toBeUndefined();
      expect(w.policy.spent(`settle:${buyId}`)).toMatchObject({ depositPlur: DEPOSIT });
      expect(w.transfersTo(CHEQUEBOOK.toLowerCase())).toHaveLength(1);
      expect(phase(w)).toBe('done');
      expect(extensionId).not.toBeNull();
    } finally {
      await w.done();
    }
  });

  // Codex round 49: the same with a chosen top-up of 0.05 xBZZ as the later
  // write. Its budget pays exactly its own amount, once; the buy's transfer,
  // a different amount, goes against the settlement. Each once, each
  // against its own budget.
  test("a buy's settlement transfer inside a later chosen top-up's write: each transfer against its own budget, once", async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      const buyId = w.service.getState().operation.id;
      w.service.dismiss(buyId);
      const topUp = w.ant.topUpSettlementDeposit.getMockImplementation();
      let settled = null;
      w.ant.topUpSettlementDeposit.mockImplementationOnce(async (args) => {
        settled = await w.settle();
        return topUp(args);
      });
      const CHOSEN = 50n * DEPOSIT;
      w.service.arm({ kind: 'deposit', amountPlur: CHOSEN.toString() }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(settled.error).toBeUndefined();
      expect(phase(w)).toBe('done');
      expect(w.policy.spent(`settle:${buyId}`)).toMatchObject({ depositPlur: DEPOSIT });
      const amounts = w.transfersTo(CHEQUEBOOK.toLowerCase()).map((sent) => erc20.decodeFunctionData('transfer', sent.data)[1]);
      expect(amounts).toEqual([DEPOSIT, CHOSEN]);
    } finally {
      await w.done();
    }
  });

  // Codex round 45: the first buy's settlement left unused and smaller
  // (its book short by half the target, its one transfer never sent); a
  // peer cashes a cheque, and the second buy's settlement is for the whole
  // target. Its transfer, before the first expires, goes against the one
  // budget that covers it, the second; one above either allowance alone
  // is refused, never paid from the two together.
  test('two settlements on one wallet before expiry: an unused smaller first one blocks nothing, the second pays once, more than either alone is refused', async () => {
    const w = await world({ holdSettlement: true });
    try {
      // Each plan priced with the deposit the book lacks now, less the xBZZ
      // the wallet holds (the first transfer never sent leaves some), as
      // Ant does (funding.rs).
      const base = w.ant.getStorageQuote.getMockImplementation();
      w.ant.getStorageQuote.mockImplementation(async (args = {}) => {
        const answer = await base(args);
        if (args.batchId) return answer;
        const due = DEPOSIT - w.deposit();
        const held = BigInt((await w.ant.getSettlementDeposit()).data.walletBzzPlur);
        const acquire = PER_CHUNK * 2n ** 20n + due - held;
        return ok({ ...answer.data, settlementDepositPlur: due.toString(), walletBzzPlur: held.toString(), bzzToAcquirePlur: (acquire > 0n ? acquire : 0n).toString() });
      });
      w.setDeposit(DEPOSIT / 2n);
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      const firstId = w.service.getState().operation.id;
      expect(w.policy.spent(`settle:${firstId}`)).toMatchObject({ depositPlur: 0n });
      // Cheques cashed: the book empty, the whole target due.
      w.setDeposit(0n);
      w.service.dismiss(firstId);
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'done');
      const secondId = w.service.getState().operation.id;
      const both = await w.send(CONTRACTS.BZZ, transfer(DEPOSIT + DEPOSIT / 2n));
      expect(both.error.code).toBe(-32003);
      const whole = await w.send(CONTRACTS.BZZ, transfer(DEPOSIT));
      expect(whole.error).toBeUndefined();
      expect(w.policy.spent(`settle:${secondId}`)).toMatchObject({ depositPlur: DEPOSIT });
      expect(w.policy.spent(`settle:${firstId}`)).toMatchObject({ depositPlur: 0n });
    } finally {
      await w.done();
    }
  });
});

test('an extension whose top-up broadcast is uncertain is reported uncertain, with the restart advice (round 8)', async () => {
  const w = await world();
  try {
    const original = w.router.broadcastRawTransaction.getMockImplementation();
    w.router.broadcastRawTransaction.mockImplementation(async (chain, raw) => {
      const tx = require('ethers').Transaction.from(raw);
      if (tx.data.startsWith(postage.getFunction('topUp').selector)) return { result: tx.hash, source: 'direct', outcome: 'uncertain' };
      return original(chain, raw);
    });
    w.service.arm({ kind: 'extend', batchId: BATCH, days: 30 }, { sender: { once() {} } });
    await until(() => ['done', 'failed'].includes(phase(w)));
    expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(why(w)).toMatch(/A restart makes the node look again for storage it owns/);
  } finally {
    await w.done();
  }
});

describe('round 9 on #1565', () => {
  const increaseDepth = new Interface(['function increaseDepth(bytes32,uint8)']);

  test('Make Bigger: a paid top-up then a mined resize failure says the top-up stands and the size did not change; a reverted top-up is definite', async () => {
    const cases = [
      ['resize storage: transaction reverted: 0x0', { phase: 'failed', outcome: 'may-have-gone-out' }, /reports that its top-up step finished/],
      ['resize storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)', { phase: 'failed', outcome: 'may-have-gone-out' }, /reports that its top-up step finished/],
      // Its swap and allowance went out first (round 24).
      ['extend storage: transaction reverted: 0x0', { phase: 'failed', outcome: 'may-have-gone-out' }, /your node reports the transaction reverted/],
    ];
    for (const [message, expected, says] of cases) {
      const w = await world();
      try {
        w.ant.extendStorage.mockImplementationOnce(async ({ batchId, amountPerChunk, maxXdaiWei }) => {
          const cost = BigInt(amountPerChunk) * 2n ** 20n;
          const paidTopUp = !message.startsWith('extend storage');
          const sent = await w.steps([
            ['swap xDAI for xBZZ', CONTRACTS.SWAP_HELPER, helper.encodeFunctionData('swapXdaiForBzz', [w.wallet.address, cost]), BigInt(maxXdaiWei)],
            ['authorise payment', CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, cost])],
            ...(paidTopUp ? [['extend storage', CONTRACTS.POSTAGE, postage.encodeFunctionData('topUp', ['0x' + batchId, BigInt(amountPerChunk)])]] : []),
          ]);
          return sent || fail(502, message);
        });
        w.service.arm({ kind: 'extend', batchId: BATCH, days: 0, depth: 21 }, { sender: { once() {} } });
        await until(() => ['done', 'failed'].includes(phase(w)));
        expect(w.service.getState().operation).toMatchObject(expected);
        expect(why(w)).toMatch(says);
        void increaseDepth;
      } finally {
        await w.done();
      }
    }
  });

  test('a lost buy answer after the batch was paid keeps the payment warning and still lets the deposit settle once', async () => {
    const w = await world({ holdSettlement: true });
    try {
      const buy = w.ant.buyStorage.getMockImplementation();
      w.ant.buyStorage.mockImplementationOnce(async (args) => {
        const answer = await buy(args);
        // Registered, then the answer was lost; Ant lists the batch with its own figures, not the quote's.
        w.stamps()[w.stamps().length - 1] = { batchID: 'cd'.repeat(32), usable: true, depth: 20, amount: '0' };
        void answer;
        return { ok: false, status: 0, data: null, message: 'error sending request for url (http://127.0.0.1:1633/v0/storage/buy): connection reset', uncertain: true };
      });
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      const settled = await w.settle();
      expect(settled.error).toBeUndefined();
      const again = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
      expect(again.error.code).toBe(-32003);
    } finally {
      await w.done();
    }
  });

  test("from the buy's answer the write budget is gone: only the settlement is open while the batch propagates", async () => {
    const w = await world({ holdSettlement: true, propagating: true });
    try {
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => phase(w) === 'confirming');
      const id = w.service.getState().operation.id;
      const open = w.policy.state().map((entry) => entry.opId);
      expect(open).not.toContain(id);
      expect(open).toContain(`settle:${id}`);
    } finally {
      await w.done();
    }
  });

  test('a buy answering after shutdown leaves nothing to settle', async () => {
    const w = await world({ holdSettlement: true });
    try {
      let release;
      const buy = w.ant.buyStorage.getMockImplementation();
      w.ant.buyStorage.mockImplementationOnce(async (args) => {
        const answer = await buy(args);
        await new Promise((resolve) => (release = resolve));
        return answer;
      });
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => typeof release === 'function');
      w.service.dispose();
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(w.policy.state()).toEqual([]);
      const settle = await w.settle();
      expect(settle.error.code).toBe(-32003);
    } finally {
      await w.done();
    }
  });
});

describe('round 9 on #1571: recording a payment is a condition of sending it, and a give-back is final', () => {
  const LOST = { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };

  test("a top-up's transfer whose record can't be saved is refused by the bridge: nothing goes out, and a new service loads nothing", async () => {
    let saved = [];
    let saving = false;
    const pendingStore = { load: () => saved, save: (entries) => (saving ? ((saved = entries), true) : false) };
    const w = await world({ pendingStore });
    try {
      w.setWalletBzz(DEPOSIT * 10n);
      w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      // The bridge's decision: refused before broadcast.
      expect(w.router.broadcastRawTransaction).not.toHaveBeenCalled();
      expect(w.broadcasts).toEqual([]);
      expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
      expect(why(w)).toMatch(/couldn't record the payment/);
      expect(w.policy.state()).toEqual([]);
      saving = true;
      w.restartFreedom();
      expect(w.service.getState().payments.open).toEqual([]);
      // Kept: the same top-up goes out, and a new service loads its record.
      w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(w.broadcasts).toHaveLength(1);
      w.restartFreedom();
      expect(saved).toEqual([expect.objectContaining({ hash: w.broadcasts[0].hash })]);
      // What the new service loaded, not only what was written: the landing its receipt proved.
      expect(saved).toEqual([expect.objectContaining({ state: 'landed' })]);
      expect(w.service.getState().payments.landed).toMatchObject({ amountPlur: '100000000000000' });
    } finally {
      await w.done();
    }
  });

  test.each([
    ['never sent', 'rejected', 0],
    ['sent', 'sent', 1],
  ])('Freedom quits while the bridge still holds a transfer, and the router then says %s: its record hears it, and a new start loads what holds', async (_label, outcome, left) => {
    const w = await world({ holdTransfers: true });
    try {
      w.setWalletBzz(DEPOSIT * 10n);
      let sending;
      w.ant.topUpSettlementDeposit.mockImplementationOnce(({ amountPlur }) => {
        sending = w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)])).catch(() => null);
        return new Promise(() => {});
      });
      w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => w.heldTransfer());
      // Freedom quits (dispose first, as main does), the node winds down, and the bridge answers then.
      const before = w.service;
      before.dispose();
      w.endHeldTransfer(outcome);
      await sending;
      await until(() => w.pendingStore.load().length === left && (left === 0 || w.pendingStore.load()[0].state === 'open'));
      // A new start loads what holds.
      w.restartFreedom();
      expect(w.service.getState().payments.open).toHaveLength(left);
    } finally {
      await w.done();
    }
  });

  test.each([
    ['the answer is lost, the budget closes, then the router says it was never sent', 'late'],
    ['the router says it was never sent, then the answer is lost', 'early'],
  ])('a give-back is final: %s, so nothing stays open and the budget stays closed', async (_label, order) => {
    const w = await world({ holdTransfers: true });
    try {
      w.setWalletBzz(DEPOSIT * 10n);
      w.ant.topUpSettlementDeposit.mockImplementationOnce(async ({ amountPlur }) => {
        const sending = w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, BigInt(amountPlur)])).catch(() => null);
        await until(() => w.heldTransfer());
        if (order === 'early') {
          w.endHeldTransfer('rejected');
          await sending;
        }
        return LOST;
      });
      w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      if (order === 'late') {
        // Admitted and not told otherwise: open, its budget closed with the result.
        expect(w.service.getState().payments.open).toHaveLength(1);
        expect(w.policy.state()).toEqual([]);
        const opId = w.service.getState().operation.id;
        expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
        w.endHeldTransfer('rejected');
        await until(() => w.service.getState().payments.open.length === 0);
        // The answer was lost, so one outcome, on screen and in its outcome,
        // also once dismissed; the given-back transfer leaves the list (round 24).
        const plain = { phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." };
        expect(w.service.getState().operation).toMatchObject(plain);
        expect(w.service.outcomeOf(opId)).toMatchObject(plain);
        w.service.dismiss(opId);
        expect(w.service.outcomeOf(opId)).toMatchObject(plain);
      }
      expect(w.service.getState().payments.open).toEqual([]);
      expect(w.pendingStore.load()).toEqual([]);
      // The retired budget got nothing back to spend.
      expect(w.policy.state()).toEqual([]);
      expect(w.broadcasts).toEqual([]);
      expect(w.service.arm({ kind: 'deposit', amountPlur: '100000000000000' }, { sender: { once() {} } })).toMatchObject({ ok: true });
    } finally {
      await w.done();
    }
  });
});

// Codex round 25, finding 4, with the real policy and bridge: what a budget
// charged stays charged when it retires and a new one opens under the same
// id, and a transfer charged to a buy stops it from pricing again.
describe('round 25: charges kept apart from the active allowance', () => {
  const BUSY = 'another on-chain operation of this node is in progress; retry when it finishes';

  test("a chequebook transfer charged to a buy during its write, then Ant's busy answer: no second POST, and 'may have gone out'", async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.ant.buyStorage.mockImplementationOnce(async () => {
        const reply = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEPOSIT]));
        expect(reply.error).toBeUndefined();
        return { ok: false, status: 409, data: { code: 409, message: BUSY }, message: BUSY };
      });
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      await until(() => ['done', 'failed'].includes(phase(w)));
      expect(w.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      expect(w.ant.buyStorage).toHaveBeenCalledTimes(1);
    } finally {
      await w.done();
    }
  });

  test("an allowance's fee charged before a node restart retired the budget, then Ant's busy answer and a definite refusal on the next write: 'may have gone out', no Try Again", async () => {
    const w = await world({ holdSettlement: true });
    try {
      w.ant.buyStorage
        .mockImplementationOnce(async () => {
          const reply = await w.send(CONTRACTS.BZZ, erc20.encodeFunctionData('approve', [CONTRACTS.POSTAGE, PER_CHUNK]));
          expect(reply.error).toBeUndefined();
          const id = w.service.getState().operation.id;
          expect(w.policy.spent(id).gasWei).toBeGreaterThan(0n);
          // The node restarts before Ant's answer is handled: the budget retires.
          w.setStatus('stopped');
          w.setStatus('running');
          expect(w.policy.spent(id)).toBeNull();
          return { ok: false, status: 409, data: { code: 409, message: BUSY }, message: BUSY };
        })
        .mockImplementationOnce(async () => ({ ok: false, status: 400, data: { code: 400, message: 'bad request' }, message: 'bad request' }));
      w.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { once() {} } });
      // It prices again after REQUOTE_MS (real time here).
      await until(() => w.ant.buyStorage.mock.calls.length === 2 && ['done', 'failed'].includes(phase(w)), 15_000);
      const op = w.service.getState().operation;
      expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      expect(w.service.arm({ tryAgain: op.id }, { sender: { once() {} } })).toMatchObject({ ok: false, stale: true });
    } finally {
      await w.done();
    }
  }, 20_000);
});

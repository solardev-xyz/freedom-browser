// What the bundled Ant may broadcast from its node wallet (node-spend-policy.js):
// real signed transactions with the calldata Ant v0.5.81 builds (ant-chain
// tx.rs), screened against the user's approvals.

const { Wallet, Interface } = require('ethers');
const { CONTRACTS, SELECTORS, MAX_FREE_FEE_WEI, classify, createNodeSpendPolicy, createRefillSettingsStore } = require('./node-spend-policy');

const node = Wallet.createRandom();
const other = Wallet.createRandom();
const CHEQUEBOOK = '0x' + 'c0'.repeat(20);
const BATCH = 'ab'.repeat(32);
const GWEI = 1_000_000_000n;

const erc20 = new Interface(['function approve(address,uint256)', 'function transfer(address,uint256)']);
const postage = new Interface([
  'function createBatch(address,uint256,uint8,uint8,bytes32,bool)',
  'function topUp(bytes32,uint256)',
  'function increaseDepth(bytes32,uint8)',
]);
const helper = new Interface(['function swapXdaiForBzz(address,uint256)']);
const book = new Interface(['function cashChequeBeneficiary(address,uint256,bytes)', 'function withdraw(uint256)']);
const factory = new Interface(['function deploySimpleSwap(address,uint256,bytes32)']);

let nonce = 0;
async function signed({ to, data = '0x', value = 0n, gasLimit = 100_000n, gasPrice = 2n * GWEI, from = node }) {
  const { Transaction } = require('ethers');
  const raw = await from.signTransaction({ to, data, value, gasLimit, gasPrice, nonce: nonce++, chainId: 100 });
  return Transaction.from(raw);
}

const tx = {
  swap: (xdaiWei, recipient = node.address) =>
    signed({ to: CONTRACTS.SWAP_HELPER, data: helper.encodeFunctionData('swapXdaiForBzz', [recipient, 1n]), value: xdaiWei, gasLimit: 400_000n }),
  approve: (plur, spender = CONTRACTS.POSTAGE) => signed({ to: CONTRACTS.BZZ, data: erc20.encodeFunctionData('approve', [spender, plur]) }),
  transfer: (plur, to = CHEQUEBOOK) => signed({ to: CONTRACTS.BZZ, data: erc20.encodeFunctionData('transfer', [to, plur]) }),
  createBatch: ({ owner = node.address, perChunk = 1000n, depth = 20, immutable = true } = {}) =>
    signed({
      to: CONTRACTS.POSTAGE,
      data: postage.encodeFunctionData('createBatch', [owner, perChunk, depth, 16, `0x${'11'.repeat(32)}`, immutable]),
      gasLimit: 1_000_000n,
    }),
  topUp: (perChunk, batch = BATCH) => signed({ to: CONTRACTS.POSTAGE, data: postage.encodeFunctionData('topUp', [`0x${batch}`, perChunk]), gasLimit: 1_000_000n }),
  increaseDepth: (depth, batch = BATCH) =>
    signed({ to: CONTRACTS.POSTAGE, data: postage.encodeFunctionData('increaseDepth', [`0x${batch}`, depth]), gasLimit: 1_000_000n }),
  cash: () => signed({ to: CHEQUEBOOK, data: book.encodeFunctionData('cashChequeBeneficiary', [node.address, 5n, '0x' + '00'.repeat(65)]), gasLimit: 200_000n }),
  withdraw: () => signed({ to: CHEQUEBOOK, data: book.encodeFunctionData('withdraw', [5n]), gasLimit: 150_000n }),
  deployBook: () =>
    signed({ to: CONTRACTS.CHEQUEBOOK_FACTORY, data: factory.encodeFunctionData('deploySimpleSwap', [node.address, 86400n, `0x${'22'.repeat(32)}`]), gasLimit: 1_500_000n }),
};

const buyBudget = (overrides = {}) => ({
  wallet: node.address,
  swapXdaiWei: 400n * 10n ** 15n,
  gasWei: 15n * 10n ** 15n,
  storagePlur: 1000n * 2n ** 20n,
  depositPlur: 10n ** 13n,
  chequebook: CHEQUEBOOK,
  batch: { action: 'buy', depth: 20, newDepth: null, perChunk: 1000n, batchId: null, immutable: true },
  ...overrides,
});

const ok = expect.objectContaining({ ok: true });
const refused = (message) => ({ ok: false, message: expect.stringContaining(message) });

describe('with no approved operation', () => {
  test('nothing that spends goes out: no swap, no allowance, no batch, no refill without a cap, no other contract', async () => {
    const policy = createNodeSpendPolicy();
    expect(await policy.screen(await tx.swap(10n ** 15n))).toEqual(refused('No purchase was approved'));
    expect(await policy.screen(await tx.approve(1000n))).toEqual(refused('No purchase was approved'));
    expect(await policy.screen(await tx.createBatch())).toEqual(refused('No purchase was approved'));
    expect(await policy.screen(await tx.topUp(1000n))).toEqual(refused('No purchase was approved'));
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(refused('No refill was approved'));
    // Plain xDAI to anyone, or a call to a contract Ant doesn't use.
    expect(await policy.screen(await signed({ to: other.address, value: 1n }))).toEqual(refused('does not recognise'));
    expect(await policy.screen(await signed({ to: other.address, data: '0xdeadbeef' }))).toEqual(refused('does not recognise'));
  });

  test('what moves no value goes out, its fee bounded: cashing a cheque, a withdrawal, a chequebook deploy', async () => {
    const policy = createNodeSpendPolicy();
    expect(await policy.screen(await tx.cash())).toEqual(ok);
    expect(await policy.screen(await tx.withdraw())).toEqual(ok);
    expect(await policy.screen(await tx.deployBook())).toEqual(ok);
    const costly = await signed({
      to: CONTRACTS.CHEQUEBOOK_FACTORY,
      data: factory.encodeFunctionData('deploySimpleSwap', [node.address, 86400n, `0x${'22'.repeat(32)}`]),
      gasLimit: 1_500_000n,
      gasPrice: MAX_FREE_FEE_WEI / 1_500_000n + 1n,
    });
    expect(await policy.screen(costly)).toEqual(refused('fee is too high'));
  });
});

describe("Ant's own chequebook refill: the standing cap (finding 2)", () => {
  const WEEK = 7 * 24 * 3600;
  test('within the cap and to a factory chequebook: sent; beyond it, without one, or elsewhere: refused', async () => {
    let at = 0;
    const deployed = new Set([CHEQUEBOOK]);
    let cap = null;
    const policy = createNodeSpendPolicy({
      getRefillCap: () => cap,
      ethCall: async ({ data }) => (deployed.has(`0x${data.slice(-40)}`) ? `0x${'0'.repeat(63)}1` : `0x${'0'.repeat(64)}`),
      now: () => at,
    });
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(refused('No refill was approved'));
    cap = { capPlur: 2n * 10n ** 13n, windowSeconds: WEEK };
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(ok);
    // The week's cap is spent.
    expect(await policy.screen(await tx.transfer(1n))).toEqual(refused('refill cap'));
    // Somewhere other than a chequebook the factory deployed.
    at += WEEK * 1000 + 1;
    expect(await policy.screen(await tx.transfer(10n ** 13n, other.address))).toEqual(refused('goes somewhere else'));
    // A new week.
    expect(await policy.screen(await tx.transfer(2n * 10n ** 13n))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(2n * 10n ** 13n + 1n))).toEqual(refused('refill cap'));
  });
});

describe('the refill record kept with the profile (Codex on #1565)', () => {
  const CAP = { capPlur: 10n ** 13n, windowSeconds: 7 * 24 * 3600 };
  const DAY = 24 * 3600 * 1000;
  const memoryStore = () => {
    let saved = [];
    return { load: () => saved, save: (entries) => ((saved = entries), true), saved: () => saved };
  };
  const factoryCall = async () => '0x' + '0'.repeat(63) + '1';

  test('a relaunch keeps the week: a second refill on day two is refused, one after the week goes out', async () => {
    let clock = 1_000 * DAY;
    const store = memoryStore();
    const make = () => createNodeSpendPolicy({ getRefillCap: () => CAP, ethCall: factoryCall, now: () => clock, refillStore: store });
    expect(await make().screen(await tx.transfer(10n ** 13n))).toEqual(ok);
    clock += DAY;
    // A new policy, as after a relaunch, reads the same record.
    expect(await make().screen(await tx.transfer(10n ** 13n))).toEqual(refused('refill cap'));
    clock += 7 * DAY;
    expect(await make().screen(await tx.transfer(10n ** 13n))).toEqual(ok);
  });

  test('a record that cannot be read, or a refill that cannot be recorded, sends nothing', async () => {
    const unreadable = createNodeSpendPolicy({
      getRefillCap: () => CAP,
      ethCall: factoryCall,
      refillStore: { load: () => null, save: () => true },
    });
    expect(await unreadable.screen(await tx.transfer(1n))).toEqual(refused("can't read"));
    const unwritable = createNodeSpendPolicy({
      getRefillCap: () => CAP,
      ethCall: factoryCall,
      refillStore: { load: () => [], save: () => false },
    });
    expect(await unwritable.screen(await tx.transfer(1n))).toEqual(refused("couldn't record"));
    // Nothing recorded means nothing spent: the same refill is still within the cap later.
    expect(await unwritable.screen(await tx.transfer(1n))).toEqual(refused("couldn't record"));
  });

  test('the settings store: the record is the antRefillLog setting, which moves with the profile', () => {
    let settings = { antRefillLog: [{ at: 5, plur: '7' }] };
    const store = createRefillSettingsStore({
      loadSettings: () => settings,
      saveSettings: (patch) => {
        settings = { ...settings, ...patch };
        return true;
      },
    });
    expect(store.load()).toEqual([{ at: 5, plur: '7' }]);
    expect(store.save([{ at: 9, plur: '1' }])).toBe(true);
    expect(settings.antRefillLog).toEqual([{ at: 9, plur: '1' }]);
    // Settings that can't be read are an unknown record; a save that fails says so.
    expect(createRefillSettingsStore({ loadSettings: () => { throw new Error('unreadable'); } }).load()).toBeNull();
    expect(createRefillSettingsStore({ loadSettings: () => ({}), saveSettings: () => false }).save([])).toBe(false);
  });

  test('a profile moved between two launches keeps the week: the record travels in its settings', async () => {
    let clock = 1_000 * DAY;
    // The same settings object stands for settings.json before and after the move.
    let settings = {};
    const store = () =>
      createRefillSettingsStore({ loadSettings: () => settings, saveSettings: (patch) => ((settings = { ...settings, ...patch }), true) });
    const before = createNodeSpendPolicy({ getRefillCap: () => CAP, ethCall: factoryCall, now: () => clock, refillStore: store() });
    expect(await before.screen(await tx.transfer(10n ** 13n))).toEqual(ok);
    // The move copies settings.json as it is; the next launch reads it there.
    settings = JSON.parse(JSON.stringify(settings));
    clock += DAY;
    const after = createNodeSpendPolicy({ getRefillCap: () => CAP, ethCall: factoryCall, now: () => clock, refillStore: store() });
    expect(await after.screen(await tx.transfer(10n ** 13n))).toEqual(refused('refill cap'));
  });

  test('while a chosen-amount deposit writes, only its own transfer of exactly that amount counts: a startup refill is refused', async () => {
    const policy = createNodeSpendPolicy({ ethCall: factoryCall });
    policy.open(1, { ...buyBudget({ batch: null, storagePlur: 0n, swapXdaiWei: 0n, depositPlur: 10n ** 15n }), exactDeposit: true });
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(refused('Not the deposit that was approved'));
    expect(policy.state()[0].spent.depositPlur).toBe(0n);
    expect(await policy.screen(await tx.transfer(10n ** 15n))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(10n ** 15n))).toEqual(refused('Not the deposit that was approved'));
  });

});

describe("a paused operation's budget is never Ant's to spend (Codex on #1565)", () => {
  test('waiting for funds, a refill with refills Off is refused, and the deposit budget stays whole for the write', async () => {
    const policy = createNodeSpendPolicy({ ethCall: async () => '0x' + '0'.repeat(63) + '1' });
    policy.open(1, buyBudget({ batch: null, storagePlur: 0n, swapXdaiWei: 0n, depositPlur: 10n ** 15n }));
    policy.pause(1);
    // Ant's own top-up at its start: no cap, so refused, and nothing counted.
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(refused('No refill was approved'));
    expect(policy.state()[0].spent.depositPlur).toBe(0n);
    // The write runs again: the whole approved deposit is there.
    policy.open(1, buyBudget({ batch: null, storagePlur: 0n, swapXdaiWei: 0n, depositPlur: 10n ** 15n }));
    expect(await policy.screen(await tx.transfer(10n ** 15n))).toEqual(ok);
  });
});

describe('an approved buy: each component within its own ceiling', () => {
  test("the swap, the allowance, the batch and the deposit, as approved, go out; the operation closed, nothing more", async () => {
    const policy = createNodeSpendPolicy();
    policy.open(7, buyBudget());
    expect(await policy.screen(await tx.swap(400n * 10n ** 15n))).toEqual(ok);
    expect(await policy.screen(await tx.approve(1000n * 2n ** 20n))).toEqual(ok);
    expect(await policy.screen(await tx.createBatch())).toEqual(ok);
    expect(await policy.screen(await tx.transfer(10n ** 13n))).toEqual(ok);
    expect(policy.state()[0].spent).toEqual({
      swapXdaiWei: 400n * 10n ** 15n,
      gasWei: (400_000n + 100_000n + 1_000_000n + 100_000n) * 2n * GWEI,
      storagePlur: 1000n * 2n ** 20n,
      depositPlur: 10n ** 13n,
    });
    policy.close(7);
    expect(await policy.screen(await tx.createBatch())).toEqual(refused('No purchase was approved'));
  });

  test('a retry finds the swap budget spent: the same swap again is refused (finding 7)', async () => {
    const policy = createNodeSpendPolicy();
    policy.open(7, buyBudget());
    expect(await policy.screen(await tx.swap(300n * 10n ** 15n))).toEqual(ok);
    expect(await policy.screen(await tx.swap(300n * 10n ** 15n))).toEqual(refused('swap is above'));
    // Re-opened at a new approval, the spent part carries over.
    policy.open(7, buyBudget());
    expect(await policy.screen(await tx.swap(200n * 10n ** 15n))).toEqual(refused('swap is above'));
    expect(await policy.screen(await tx.swap(100n * 10n ** 15n))).toEqual(ok);
  });

  test("each component apart: a deposit can't spend the storage's xBZZ, nor a batch the deposit's (finding 5)", async () => {
    const policy = createNodeSpendPolicy();
    policy.open(7, buyBudget({ storagePlur: 1000n * 2n ** 20n, depositPlur: 0n }));
    expect(await policy.screen(await tx.transfer(1n))).toEqual(refused('deposit is above'));
    expect(await policy.screen(await tx.approve(1000n * 2n ** 20n + 1n))).toEqual(refused('storage payment is above'));
    // A deeper batch, a higher per-chunk balance, another owner, mutable: not the one approved.
    expect(await policy.screen(await tx.createBatch({ depth: 21 }))).toEqual(refused('Not the storage'));
    expect(await policy.screen(await tx.createBatch({ perChunk: 1001n }))).toEqual(refused('price is above'));
    expect(await policy.screen(await tx.createBatch({ owner: other.address }))).toEqual(refused('someone else'));
    expect(await policy.screen(await tx.createBatch({ immutable: false }))).toEqual(refused('Not the storage'));
    // An allowance to anyone but the PostageStamp; a swap paying someone else.
    expect(await policy.screen(await tx.approve(1n, other.address))).toEqual(refused('another contract'));
    expect(await policy.screen(await tx.swap(1n, other.address))).toEqual(refused('pays someone else'));
    // A deposit to another address than the approved chequebook is refused, and counts nothing.
    policy.close(7);
    policy.open(8, buyBudget());
    expect(await policy.screen(await tx.transfer(10n ** 12n, other.address))).toEqual(refused('goes somewhere else'));
    expect(policy.state().find((entry) => entry.opId === 8).spent.depositPlur).toBe(0n);
  });

  test('the network fees count against the approved reserve', async () => {
    const policy = createNodeSpendPolicy();
    policy.open(7, buyBudget({ gasWei: 1_000_000n * 2n * GWEI }));
    expect(await policy.screen(await tx.createBatch())).toEqual(ok);
    expect(await policy.screen(await tx.approve(1n))).toEqual(refused('network fee is above'));
  });

  test("another wallet's transaction isn't the operation's", async () => {
    const policy = createNodeSpendPolicy();
    policy.open(7, buyBudget());
    const theirs = await signed({ from: other, to: CONTRACTS.SWAP_HELPER, data: helper.encodeFunctionData('swapXdaiForBzz', [other.address, 1n]), value: 1n });
    expect(await policy.screen(theirs)).toEqual(refused('No purchase was approved'));
  });
});

describe('an approved extension: the batch, its depth and the resize', () => {
  const extend = (overrides = {}) =>
    buyBudget({
      depositPlur: 0n,
      storagePlur: 500n * 2n ** 20n,
      batch: { action: 'extend', depth: 20, newDepth: 21, perChunk: 500n, batchId: BATCH, immutable: null },
      ...overrides,
    });

  test('a top-up of the approved batch at its depth, then the resize to the approved depth', async () => {
    const policy = createNodeSpendPolicy();
    policy.open(9, extend());
    expect(await policy.screen(await tx.topUp(500n))).toEqual(ok);
    expect(await policy.screen(await tx.increaseDepth(21))).toEqual(ok);
  });

  test('another batch, a higher per-chunk balance, another depth, or a second top-up: refused', async () => {
    const policy = createNodeSpendPolicy();
    policy.open(9, extend());
    expect(await policy.screen(await tx.topUp(500n, 'cd'.repeat(32)))).toEqual(refused('Not the storage'));
    expect(await policy.screen(await tx.topUp(501n))).toEqual(refused('price is above'));
    expect(await policy.screen(await tx.increaseDepth(22))).toEqual(refused('Not the resize'));
    expect(await policy.screen(await tx.createBatch())).toEqual(refused('No storage purchase was approved'));
    expect(await policy.screen(await tx.topUp(500n))).toEqual(ok);
    expect(await policy.screen(await tx.topUp(1n))).toEqual(refused('storage payment is above'));
  });
});

describe('the decoder', () => {
  test("reads Ant's calls and nothing else as what they are", async () => {
    expect(classify(await tx.swap(5n))).toMatchObject({ kind: 'swap', xdaiWei: 5n, recipient: node.address.toLowerCase() });
    expect(classify(await tx.createBatch())).toMatchObject({ kind: 'create-batch', depth: 20, perChunk: 1000n, immutable: true });
    expect(classify(await tx.increaseDepth(22))).toMatchObject({ kind: 'increase-depth', batchId: BATCH, depth: 22 });
    // An xDAI value on anything but the swap is not something Ant sends.
    expect(classify(await signed({ to: CONTRACTS.BZZ, data: erc20.encodeFunctionData('transfer', [CHEQUEBOOK, 1n]), value: 1n }))).toEqual({
      kind: 'unknown',
    });
    expect(classify(await signed({ to: CONTRACTS.POSTAGE, data: '0x12345678' }))).toEqual({ kind: 'unknown' });
  });

  // Ant v0.5.81's BzzSwapHelper initcode (contracts/BzzSwapHelper.bin) and
  // zero salt: tx.rs `create2_deploy_calldata`.
  const HELPER_INITCODE = require('fs')
    .readFileSync(require('path').join(__dirname, '../../../test/fixtures/ant-swap-helper/BzzSwapHelper-v0.5.81.bin'), 'utf8')
    .trim();
  const deployCall = (initcode, salt = '00'.repeat(32)) => `0x${salt}${initcode}`;

  test('a CREATE2 deploy is the swap helper only when its salt and initcode give the pinned address', async () => {
    expect(classify(await signed({ to: CONTRACTS.CREATE2_DEPLOYER, data: deployCall(HELPER_INITCODE), gasLimit: 600_000n }))).toEqual({
      kind: 'helper-deploy',
    });
    // Another contract, the same contract under another salt, or no initcode at all: not the helper.
    const tampered = `${HELPER_INITCODE.slice(0, -2)}00`;
    for (const data of [deployCall(tampered), deployCall(HELPER_INITCODE, '01'.repeat(32)), deployCall(''), '0x']) {
      expect(classify(await signed({ to: CONTRACTS.CREATE2_DEPLOYER, data, gasLimit: 600_000n }))).toEqual({ kind: 'unknown' });
    }
  });
});

describe("the payments an operation let out, told to the payment book (#1568, #1571)", () => {
  test('each admission is numbered; one no listener could keep is refused and not counted; its release still reaches its record once the budget is retired', async () => {
    const policy = createNodeSpendPolicy({});
    const events = [];
    let keep = true;
    policy.subscribeSwaps((event) => {
      events.push(event);
      return event.type === 'admitted' ? keep : undefined;
    });
    policy.open(1, buyBudget());
    const swap = await tx.swap(100n * 10n ** 15n);
    const first = await policy.screen(swap);
    const again = await policy.screen(swap);
    expect([first.ok, again.ok]).toEqual([true, true]);
    // The same transaction admitted twice: two admissions, each its own number.
    const [a, b] = events.map((event) => event.admission);
    expect(events.map((event) => [event.type, event.hash])).toEqual([['admitted', swap.hash], ['admitted', swap.hash]]);
    expect(a).not.toBe(b);
    expect(policy.spent(1).swapXdaiWei).toBe(200n * 10n ** 15n);
    // Its record couldn't be saved: not sent, and nothing counted.
    keep = false;
    expect(await policy.screen(await tx.swap(100n * 10n ** 15n))).toEqual(refused("couldn't record the payment"));
    expect(policy.spent(1).swapXdaiWei).toBe(200n * 10n ** 15n);
    // A listener that throws keeps nothing either.
    const throwing = createNodeSpendPolicy({});
    throwing.subscribeSwaps(() => {
      throw new Error('disk full');
    });
    throwing.open(1, buyBudget());
    expect(await throwing.screen(await tx.swap(1n))).toEqual(refused("couldn't record the payment"));
    // The budget retires (a node stop); the bridge then says the second was never sent:
    // its record hears it, and the retired budget gets nothing back.
    policy.close(1);
    events.length = 0;
    again.release();
    expect(events).toEqual([expect.objectContaining({ type: 'released', kind: 'swap', hash: swap.hash, admission: b })]);
    expect(policy.spent(1)).toBeNull();
  });

  test('overlapping requests that each wait for the factory lookup can never take the same room twice', async () => {
    let answer = [];
    const ethCall = (call) => new Promise((resolve) => answer.push({ call, resolve }));
    // The factory deployed it; for an addressless budget, the issuer is
    // this wallet too (rounds 39, 41: a second lookup after the first).
    const reply = ({ call, resolve }) =>
      resolve(call.data.startsWith(`0x${SELECTORS.issuer}`) ? `0x${'0'.repeat(24)}${node.address.slice(2).toLowerCase()}` : '0x' + '0'.repeat(63) + '1');
    const answerAll = async () => {
      for (let round = 0; round < 4; round += 1) {
        const pending = answer;
        answer = [];
        pending.forEach(reply);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const policy = createNodeSpendPolicy({ ethCall });
    // A top-up with no chequebook known: each transfer waits for the factory lookup.
    policy.open(1, buyBudget({ batch: null, storagePlur: 0n, depositPlur: 10n ** 15n, chequebook: null }));
    const first = policy.screen(await tx.transfer(10n ** 15n));
    const second = policy.screen(await tx.transfer(10n ** 15n));
    await new Promise((resolve) => setImmediate(resolve));
    expect(answer).toHaveLength(2);
    await answerAll();
    expect((await Promise.all([first, second])).map((result) => result.ok).sort()).toEqual([false, true]);
    expect(policy.spent(1).depositPlur).toBe(10n ** 15n);
    // The weekly refill cap the same way, with no operation open.
    answer = [];
    let log = [];
    const refills = createNodeSpendPolicy({
      ethCall,
      getRefillCap: () => ({ capPlur: 10n ** 13n, windowSeconds: 604800 }),
      refillStore: { load: () => log, save: (entries) => ((log = entries), true) },
    });
    const one = refills.screen(await tx.transfer(10n ** 13n));
    const two = refills.screen(await tx.transfer(10n ** 13n));
    await new Promise((resolve) => setImmediate(resolve));
    await answerAll();
    expect((await Promise.all([one, two])).map((result) => result.ok).sort()).toEqual([false, true]);
    expect(log).toHaveLength(1);
    // A budget retired while the lookup was out spends nothing.
    answer = [];
    policy.close(1);
    policy.open(2, buyBudget({ batch: null, storagePlur: 0n, depositPlur: 10n ** 15n, chequebook: null }));
    const late = policy.screen(await tx.transfer(10n ** 15n));
    await new Promise((resolve) => setImmediate(resolve));
    policy.close(2);
    await answerAll();
    expect(await late).toEqual(refused('No purchase was approved'));
  });

  test('a listener hears each swap and top-up transfer let out, and each given back (round 18)', async () => {
    const factoryCall = async () => '0x' + '0'.repeat(63) + '1';
    const policy = createNodeSpendPolicy({ ethCall: factoryCall });
    const events = [];
    const stop = policy.subscribeSwaps((event) => events.push(event));
    policy.open(1, { ...buyBudget({ batch: null, storagePlur: 0n, depositPlur: 10n ** 15n }), exactDeposit: true });
    const swap = await tx.swap(100n * 10n ** 15n);
    const swapAdmitted = await policy.screen(swap);
    const transfer = await tx.transfer(10n ** 15n);
    const transferAdmitted = await policy.screen(transfer);
    expect(events).toEqual([
      expect.objectContaining({ type: 'admitted', kind: 'swap', opId: 1, hash: swap.hash }),
      expect.objectContaining({ type: 'admitted', kind: 'transfer', opId: 1, hash: transfer.hash, chequebook: CHEQUEBOOK.toLowerCase(), bzzPlur: 10n ** 15n }),
    ]);
    // The transfer's broadcast comes back uncertain: told at once.
    transferAdmitted.markUncertain();
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: 'uncertain', kind: 'transfer', hash: transfer.hash }));
    events.pop();
    swapAdmitted.release();
    transferAdmitted.release();
    expect(events.slice(2)).toEqual([
      expect.objectContaining({ type: 'released', kind: 'swap', hash: swap.hash }),
      expect.objectContaining({ type: 'released', kind: 'transfer', hash: transfer.hash }),
    ]);
    stop();
    await policy.screen(await tx.swap(1n));
    expect(events).toHaveLength(4);
  });
});

describe('a broadcast that fails gives its admission back (round 4 on #1565)', () => {
  test("an operation's transfer and a refill are uncounted when released; released twice, still once", async () => {
    const factoryCall = async () => '0x' + '0'.repeat(63) + '1';
    const policy = createNodeSpendPolicy({ ethCall: factoryCall });
    policy.open(1, { ...buyBudget({ batch: null, storagePlur: 0n, swapXdaiWei: 0n, depositPlur: 10n ** 15n }), exactDeposit: true });
    const admitted = await policy.screen(await tx.transfer(10n ** 15n));
    expect(policy.state()[0].spent.depositPlur).toBe(10n ** 15n);
    admitted.release();
    admitted.release();
    expect(policy.state()[0].spent.depositPlur).toBe(0n);
    policy.close(1);

    let log = [];
    const refills = createNodeSpendPolicy({
      getRefillCap: () => ({ capPlur: 10n ** 13n, windowSeconds: 604800 }),
      ethCall: factoryCall,
      refillStore: { load: () => log, save: (entries) => ((log = entries), true) },
    });
    const refill = await refills.screen(await tx.transfer(10n ** 13n));
    expect(log).toHaveLength(1);
    refill.release();
    expect(log).toHaveLength(0);
    // The week's allowance is whole again.
    expect(await refills.screen(await tx.transfer(10n ** 13n))).toEqual(ok);
  });
});

describe('coverage carried forward (round 8 on #1565)', () => {
  const factory = (answer) => async () => '0x' + '0'.repeat(63) + (answer ? '1' : '0');
  const DEP = 10n ** 13n;

  test("a settlement pays only its book, in parts, within its gas, until it's retired", async () => {
    const policy = createNodeSpendPolicy({ ethCall: factory(true) });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: 10n ** 15n });
    expect(await policy.screen(await tx.transfer(DEP, other.address))).toEqual(refused('goes somewhere else'));
    expect(await policy.screen(await tx.transfer(DEP / 2n))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(DEP / 2n))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(1n))).toEqual(refused('No refill was approved'));
    // Not a batch, not an allowance.
    expect(await policy.screen(await tx.approve(1n))).toEqual(refused('No purchase was approved'));
    policy.close('settle:1');
    // An unknown book: only one the factory deployed.
    const unknown = createNodeSpendPolicy({ ethCall: factory(false) });
    unknown.openSettlement('settle:2', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: 10n ** 15n });
    expect(await unknown.screen(await tx.transfer(DEP))).toEqual(refused('goes somewhere else'));
    // Its gas runs out first: refused.
    const tight = createNodeSpendPolicy({ ethCall: factory(true) });
    tight.openSettlement('settle:3', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: 1n });
    expect(await tight.screen(await tx.transfer(DEP))).toEqual(refused('network fee'));
  });

  // Codex round 39 on #1571: a first buy's book doesn't exist when the buy
  // answers, so its settlement has no address. The deposit goes only to a
  // book the factory deployed whose issuer is this wallet, then only to
  // that one book, within what is left.
  test("a first buy's settlement pays only a factory book this wallet issues, then only that book", async () => {
    const NEW_BOOK = '0x' + 'd1'.repeat(20);
    const THEIRS = '0x' + 'd2'.repeat(20);
    const ANOTHER = '0x' + 'd3'.repeat(20);
    const issuers = new Map([[NEW_BOOK, node.address], [THEIRS, other.address], [ANOTHER, node.address]]);
    const ethCall = async ({ to, data }) => {
      if (data.startsWith(`0x${SELECTORS.issuer}`)) return `0x${'0'.repeat(24)}${issuers.get(to.toLowerCase()).slice(2).toLowerCase()}`;
      return issuers.has(`0x${data.slice(-40)}`) ? `0x${'0'.repeat(63)}1` : `0x${'0'.repeat(64)}`;
    };
    const policy = createNodeSpendPolicy({ ethCall });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: 10n ** 15n });
    // Ant deploys the book: its fee bounded as with no budget open, not by
    // the fees the settlement has left.
    expect(await policy.screen(await tx.deployBook())).toEqual(ok);
    // Another wallet's factory book: refused.
    expect(await policy.screen(await tx.transfer(DEP, THEIRS))).toEqual(refused('goes somewhere else'));
    expect(await policy.screen(await tx.transfer(DEP / 2n, NEW_BOOK))).toEqual(ok);
    // Then that book only, even another this wallet issues.
    expect(await policy.screen(await tx.transfer(DEP / 2n, ANOTHER))).toEqual(refused('goes somewhere else'));
    expect(await policy.screen(await tx.transfer(DEP / 2n, NEW_BOOK))).toEqual(ok);
    // The deposit spent: a second attempt of the whole is refused.
    expect(await policy.screen(await tx.transfer(DEP, NEW_BOOK))).toEqual(refused('No refill was approved'));
  });

  // Round 41: a write's own budget with no address bound (a first buy's)
  // lets the deposit go only to a factory book this wallet issues, too.
  test("an addressless write budget pays only a factory book this wallet issues", async () => {
    const MINE = '0x' + 'e1'.repeat(20);
    const THEIRS = '0x' + 'e2'.repeat(20);
    const issuers = new Map([[MINE, node.address], [THEIRS, other.address]]);
    const ethCall = async ({ to, data }) => {
      if (data.startsWith(`0x${SELECTORS.issuer}`)) return `0x${'0'.repeat(24)}${issuers.get(to.toLowerCase()).slice(2).toLowerCase()}`;
      return issuers.has(`0x${data.slice(-40)}`) ? `0x${'0'.repeat(63)}1` : `0x${'0'.repeat(64)}`;
    };
    const policy = createNodeSpendPolicy({ ethCall });
    policy.open(1, buyBudget({ batch: null, storagePlur: 0n, depositPlur: DEP, chequebook: null }));
    expect(await policy.screen(await tx.transfer(DEP, THEIRS))).toEqual(refused('goes somewhere else'));
    expect(await policy.screen(await tx.transfer(DEP, MINE))).toEqual(ok);
  });

  test("a write's own budget is chosen before a settlement for the same wallet", async () => {
    const policy = createNodeSpendPolicy({ ethCall: factory(true) });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: 10n ** 15n });
    policy.open(2, buyBudget());
    expect(await policy.screen(await tx.transfer(DEP))).toEqual(ok);
    expect(policy.state().find((entry) => entry.opId === 2).spent.depositPlur).toBe(DEP);
    expect(policy.state().find((entry) => entry.opId === 'settle:1').spent.depositPlur).toBe(0n);
  });

  test('a released transfer gives back its gas too; an uncertain one is told', async () => {
    const policy = createNodeSpendPolicy({ ethCall: factory(true) });
    const events = [];
    policy.subscribeSwaps((event) => events.push(event));
    policy.open(1, buyBudget());
    const admitted = await policy.screen(await tx.transfer(DEP));
    expect(policy.state()[0].spent.gasWei).toBeGreaterThan(0n);
    admitted.release();
    expect(policy.state()[0].spent).toMatchObject({ gasWei: 0n, depositPlur: 0n });
    const second = await policy.screen(await tx.transfer(DEP));
    second.markUncertain();
    expect(events.at(-1)).toMatchObject({ type: 'uncertain', kind: 'transfer', opId: 1 });
  });

  test('each weekly-refill guard on its own: no limit, beyond it, not a factory book, an unrecordable refill', async () => {
    const cap = { capPlur: DEP, windowSeconds: 604800 };
    const store = (save = true) => {
      let log = [];
      return { load: () => log, save: (entries) => (save ? ((log = entries), true) : false) };
    };
    expect(await createNodeSpendPolicy({ ethCall: factory(true), refillStore: store() }).screen(await tx.transfer(1n))).toEqual(refused('No refill was approved'));
    expect(await createNodeSpendPolicy({ getRefillCap: () => cap, ethCall: factory(true), refillStore: store() }).screen(await tx.transfer(DEP + 1n))).toEqual(refused('refill cap'));
    expect(await createNodeSpendPolicy({ getRefillCap: () => cap, ethCall: factory(false), refillStore: store() }).screen(await tx.transfer(1n))).toEqual(refused('goes somewhere else'));
    expect(await createNodeSpendPolicy({ getRefillCap: () => cap, ethCall: factory(true), refillStore: store(false) }).screen(await tx.transfer(1n))).toEqual(refused("couldn't record"));
  });
});

describe('settlement scope, carried (round 9 on #1565)', () => {
  const factory = async () => '0x' + '0'.repeat(63) + '1';
  const DEP = 10n ** 13n;
  test('a second part that would pass the cumulative gas is refused; a batch call is refused; nothing passes after close', async () => {
    const policy = createNodeSpendPolicy({ ethCall: factory });
    const oneFee = 100_000n * 2_000_000_000n;
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: oneFee * 2n + oneFee / 2n });
    // A batch payment is never a settlement's (refused on its fee or its kind).
    expect((await policy.screen(await tx.createBatch())).ok).toBe(false);
    expect(policy.state()[0].spent.storagePlur).toBe(0n);
    const first = await signed({ to: CONTRACTS.BZZ, data: erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEP / 2n]), gasLimit: 100_000n, gasPrice: 2_000_000_000n });
    expect(await policy.screen(first)).toEqual(ok);
    const second = await signed({ to: CONTRACTS.BZZ, data: erc20.encodeFunctionData('transfer', [CHEQUEBOOK, DEP / 2n]), gasLimit: 200_000n, gasPrice: 2_000_000_000n });
    expect(await policy.screen(second)).toEqual(refused('network fee'));
    policy.close('settle:1');
    expect(await policy.screen(await tx.transfer(1n))).toEqual(refused('No refill was approved'));
  });
});

// Codex round 46: several settlements of one wallet open, no write. The one
// that can pay a transfer is charged, chosen after the last lookup, never
// lost to one that retired during it, and never two together.
describe('several settlements open (Codex rounds 45, 46)', () => {
  const DEP = 10n ** 13n;
  const NEW_BOOK = '0x' + 'd1'.repeat(20);
  const THEIRS = '0x' + 'd2'.repeat(20);
  const issuers = new Map([[NEW_BOOK, node.address], [THEIRS, other.address]]);
  // The factory and issuer lookups, counted; `onCall(n)` runs at each.
  const lookups = (onCall = () => {}) => {
    let calls = 0;
    const ethCall = async ({ to, data }) => {
      calls += 1;
      onCall(calls);
      if (data.startsWith(`0x${SELECTORS.issuer}`)) return `0x${'0'.repeat(24)}${issuers.get(to.toLowerCase()).slice(2).toLowerCase()}`;
      return issuers.has(`0x${data.slice(-40)}`) ? `0x${'0'.repeat(63)}1` : `0x${'0'.repeat(64)}`;
    };
    return { ethCall, calls: () => calls };
  };
  const GAS = 10n ** 15n;

  test("an unbound first settlement and a second bound to the book: the transfer goes against the second, whatever a lookup meanwhile retires", async () => {
    let policy = null;
    // From a third lookup on, the first settlement's time is up.
    const counted = lookups((n) => n > 2 && policy.close('settle:1'));
    policy = createNodeSpendPolicy({ ethCall: counted.ethCall });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: GAS });
    policy.openSettlement('settle:2', { wallet: node.address, chequebook: NEW_BOOK, depositPlur: DEP, gasWei: GAS });
    expect(await policy.screen(await tx.transfer(DEP, NEW_BOOK))).toEqual(ok);
    expect(policy.spent('settle:2')).toMatchObject({ depositPlur: DEP });
    expect(policy.spent('settle:1')?.depositPlur ?? 0n).toBe(0n);
  });

  test('two unbound settlements: one lookup for the request, and the one still open after it is charged', async () => {
    let policy = null;
    // The first settlement's time is up during the lookup itself.
    const counted = lookups((n) => n === 2 && policy.close('settle:1'));
    policy = createNodeSpendPolicy({ ethCall: counted.ethCall });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: GAS });
    policy.openSettlement('settle:2', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: GAS });
    expect(await policy.screen(await tx.transfer(DEP, NEW_BOOK))).toEqual(ok);
    expect(counted.calls()).toBe(2);
    expect(policy.spent('settle:2')).toMatchObject({ depositPlur: DEP });
  });

  test('a destination no lookup confirms, and a transfer only both together would cover, are refused', async () => {
    const counted = lookups();
    const policy = createNodeSpendPolicy({ ethCall: counted.ethCall });
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: null, depositPlur: DEP, gasWei: GAS });
    policy.openSettlement('settle:2', { wallet: node.address, chequebook: NEW_BOOK, depositPlur: DEP, gasWei: GAS });
    expect(await policy.screen(await tx.transfer(DEP, THEIRS))).toEqual(refused('goes somewhere else'));
    expect(await policy.screen(await tx.transfer(2n * DEP, NEW_BOOK))).toEqual(refused('above what was approved'));
    expect(policy.spent('settle:1')?.depositPlur ?? 0n).toBe(0n);
    expect(policy.spent('settle:2')).toMatchObject({ depositPlur: 0n });
  });
});

// Codex round 48: a write running whose own budget can't pay a transfer (an
// extension has no deposit): a live settlement covering it pays it, and
// only that one is charged. A chosen deposit's write pays exactly its own
// transfer, and no settlement stands in for another.
describe('a transfer during a write (Codex round 48)', () => {
  const DEP = 10n ** 13n;
  const GAS = 10n ** 15n;
  const extensionBudget = () => buyBudget({ swapXdaiWei: 0n, storagePlur: 1000n * 2n ** 20n, depositPlur: 0n, batch: { action: 'extend', depth: 20, newDepth: null, perChunk: 1000n, batchId: BATCH, immutable: true } });

  test("an extension's write and a buy's live settlement: the settlement pays the transfer, once", async () => {
    const policy = createNodeSpendPolicy({ ethCall: async () => '0x' + '0'.repeat(63) + '1' });
    policy.open(7, extensionBudget());
    policy.openSettlement('settle:1', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: GAS });
    expect(await policy.screen(await tx.transfer(DEP))).toEqual(ok);
    expect(policy.spent('settle:1')).toMatchObject({ depositPlur: DEP });
    expect(policy.spent(7)).toMatchObject({ depositPlur: 0n });
    // Spent: a second one is refused against the write's own budget.
    expect(await policy.screen(await tx.transfer(DEP))).toEqual(refused('above what was approved'));
  });

  // Round 49: a chosen deposit's write pays exactly its own amount, once;
  // the buy's settlement transfer, a different amount, goes against the
  // settlement that covers it. Each is charged to its own budget. With no
  // settlement, another amount is refused as before.
  test("a chosen deposit's write and a buy's live settlement: each transfer against its own budget, once", async () => {
    const CHOSEN = 50n * DEP;
    const policy = createNodeSpendPolicy({ ethCall: async () => '0x' + '0'.repeat(63) + '1' });
    policy.open(8, buyBudget({ swapXdaiWei: 0n, storagePlur: 0n, batch: null, depositPlur: CHOSEN, exactDeposit: true }));
    policy.openSettlement('settle:2', { wallet: node.address, chequebook: CHEQUEBOOK, depositPlur: DEP, gasWei: GAS });
    expect(await policy.screen(await tx.transfer(DEP))).toEqual(ok);
    expect(await policy.screen(await tx.transfer(CHOSEN))).toEqual(ok);
    expect(policy.spent('settle:2')).toMatchObject({ depositPlur: DEP });
    expect(policy.spent(8)).toMatchObject({ depositPlur: CHOSEN });
    // Neither again.
    expect(await policy.screen(await tx.transfer(DEP))).toEqual(refused('Not the deposit that was approved'));
    const alone = createNodeSpendPolicy({ ethCall: async () => '0x' + '0'.repeat(63) + '1' });
    alone.open(9, buyBudget({ swapXdaiWei: 0n, storagePlur: 0n, batch: null, depositPlur: CHOSEN, exactDeposit: true }));
    expect(await alone.screen(await tx.transfer(DEP))).toEqual(refused('Not the deposit that was approved'));
  });
});

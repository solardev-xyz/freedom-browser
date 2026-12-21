'use strict';

/**
 * What the bundled Ant may broadcast from its node wallet.
 *
 * The bundled node signs its own transactions but sends every one through
 * main's chain bridge (ant-chain-bridge.js, `eth_sendRawTransaction`), so
 * the bridge is where main can refuse one. Each transaction is decoded
 * against the contracts Ant v0.5.81 uses (ant-chain's tx.rs and
 * funding.rs) and let through only when it fits:
 *
 *   - an active operation the user approved in the approvals panel (`open`
 *     here, called by publish-setup-service.js right before its write),
 *     each component within that approval's own ceiling, counted when the
 *     bridge admits it (before it is routed), so a retry can't spend the
 *     same budget twice:
 *       - the swap (`BzzSwapHelper.swapXdaiForBzz`, its xDAI value) within
 *         the approved swap input, to the node wallet itself;
 *       - the storage's xBZZ: the PostageStamp allowance (`approve`) and
 *         what `createBatch` or `topUp` pulls (per-chunk balance times
 *         2^depth) within the approved storage price, at the approved
 *         depth, per-chunk balance, owner, batch and immutability;
 *       - `increaseDepth` to the approved depth of the approved batch;
 *       - the chequebook deposit (`transfer` of xBZZ) within the approved
 *         deposit, to the approved chequebook or, before one exists, to one
 *         the factory deployed;
 *       - each transaction's network fee (gas limit times gas price) within
 *         the approved gas reserve;
 *   - or Ant's own refill of its chequebook (an xBZZ `transfer` to it with
 *     no operation's write running), within the standing refill cap the
 *     user set in the approvals panel, counted against a record kept with
 *     the profile so a relaunch starts no fresh allowance; with no cap set,
 *     or a record that can't be read or written, refused;
 *   - or, with no operation's write running, a transaction that moves no
 *     value: deploying the chequebook, cashing a cheque paid to the node, a
 *     withdrawal from its own chequebook. Its fee is bounded
 *     (MAX_FREE_FEE_WEI). The swap helper deploys only inside an operation.
 *
 * An operation's budget counts only while its write runs (`open` before
 * the write, `pause` while it waits for funds, a new price or a retry), so
 * nothing Ant does on its own then (a refill at its start) spends it. From
 * a buy's answer, only a settlement budget stays (`openSettlement`): what is
 * left of its deposit and fees, for its chequebook, chosen after any write's
 * own budget, through the batch's propagation, retired by the caller on
 * expiry, a node stop or restart (whatever the phase), and shutdown, and
 * spent out on settlement. A retired budget stays retired (`close` marks
 * it): a release after that restores nothing. What a transaction is let through for counts at
 * once; a broadcast refused, or one that sent nothing, gives it back
 * (`release`), and one sent only uncertainly stays counted and marked
 * (`markUncertain`).
 *
 * Anything else that moves value is refused: another contract, another
 * method, an xDAI value on anything but the swap, an allowance to anyone
 * but the PostageStamp. External nodes don't use the bridge; for them the
 * panel's approval is all main can ask for.
 */

const { id: keccakId, AbiCoder, getAddress, getCreate2Address, keccak256 } = require('ethers');

const CONTRACTS = Object.freeze({
  // ant-chain lib.rs and chequebook.rs, v0.5.81.
  BZZ: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da',
  POSTAGE: '0x45a1502382541cd610cc9068e88727426b696293',
  CREATE2_DEPLOYER: '0x4e59b44847b379578588920ca78fbf26c0b4956c',
  // tx.rs `swap_helper_address_is_pinned`.
  SWAP_HELPER: '0x5f346eee2056edfae2a98e6675f63f34702c3f68',
  CHEQUEBOOK_FACTORY: '0xc2d5a532cf69aa9a1378737d8ccdef884b6e7420',
});

const selector = (signature) => keccakId(signature).slice(2, 10);
const SELECTORS = Object.freeze({
  approve: selector('approve(address,uint256)'),
  transfer: selector('transfer(address,uint256)'),
  createBatch: selector('createBatch(address,uint256,uint8,uint8,bytes32,bool)'),
  topUp: selector('topUp(bytes32,uint256)'),
  increaseDepth: selector('increaseDepth(bytes32,uint8)'),
  swap: selector('swapXdaiForBzz(address,uint256)'),
  deployChequebook: selector('deploySimpleSwap(address,uint256,bytes32)'),
  cashCheque: selector('cashChequeBeneficiary(address,uint256,bytes)'),
  withdraw: selector('withdraw(uint256)'),
  deployedContracts: selector('deployedContracts(address)'),
});

// A value-free transaction's fee with no operation running: Ant's largest
// gas limit (1.5M, a chequebook deploy) at 5 gwei, well above its fixed
// 2 gwei.
const MAX_FREE_FEE_WEI = 1_500_000n * 5_000_000_000n;

const coder = AbiCoder.defaultAbiCoder();
const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : null);

function decodeArgs(types, data) {
  try {
    return coder.decode(types, `0x${data.slice(10)}`);
  } catch {
    return null;
  }
}

/**
 * What a signed transaction does, as far as the node wallet's money goes.
 * `{ kind, ... }`, or `{ kind: 'unknown' }`.
 */
function classify(tx) {
  const to = lower(tx.to);
  const data = typeof tx.data === 'string' ? tx.data.toLowerCase() : '0x';
  const sel = data.length >= 10 ? data.slice(2, 10) : null;
  const value = BigInt(tx.value ?? 0n);
  if (to === null) return { kind: 'unknown' };
  if (to === CONTRACTS.SWAP_HELPER && sel === SELECTORS.swap) {
    const args = decodeArgs(['address', 'uint256'], data);
    if (!args) return { kind: 'unknown' };
    return { kind: 'swap', xdaiWei: value, recipient: lower(args[0]) };
  }
  if (value !== 0n) return { kind: 'unknown' };
  if (to === CONTRACTS.CREATE2_DEPLOYER) {
    return isSwapHelperDeploy(data) ? { kind: 'helper-deploy' } : { kind: 'unknown' };
  }
  if (to === CONTRACTS.CHEQUEBOOK_FACTORY && sel === SELECTORS.deployChequebook) return { kind: 'chequebook-deploy' };
  if (to === CONTRACTS.BZZ && sel === SELECTORS.approve) {
    const args = decodeArgs(['address', 'uint256'], data);
    return args ? { kind: 'approve', spender: lower(args[0]), bzzPlur: args[1] } : { kind: 'unknown' };
  }
  if (to === CONTRACTS.BZZ && sel === SELECTORS.transfer) {
    const args = decodeArgs(['address', 'uint256'], data);
    return args ? { kind: 'transfer', recipient: lower(args[0]), bzzPlur: args[1] } : { kind: 'unknown' };
  }
  if (to === CONTRACTS.POSTAGE && sel === SELECTORS.createBatch) {
    const args = decodeArgs(['address', 'uint256', 'uint8', 'uint8', 'bytes32', 'bool'], data);
    if (!args) return { kind: 'unknown' };
    return { kind: 'create-batch', owner: lower(args[0]), perChunk: args[1], depth: Number(args[2]), immutable: args[5] };
  }
  if (to === CONTRACTS.POSTAGE && sel === SELECTORS.topUp) {
    const args = decodeArgs(['bytes32', 'uint256'], data);
    return args ? { kind: 'top-up', batchId: args[0].slice(2), perChunk: args[1] } : { kind: 'unknown' };
  }
  if (to === CONTRACTS.POSTAGE && sel === SELECTORS.increaseDepth) {
    const args = decodeArgs(['bytes32', 'uint8'], data);
    return args ? { kind: 'increase-depth', batchId: args[0].slice(2), depth: Number(args[1]) } : { kind: 'unknown' };
  }
  if (sel === SELECTORS.cashCheque) return { kind: 'cash-cheque' };
  if (sel === SELECTORS.withdraw && data.length === 10 + 64) return { kind: 'withdraw' };
  return { kind: 'unknown' };
}

/**
 * Whether `data`, a call to the CREATE2 deployer, deploys exactly Ant's
 * BzzSwapHelper: tx.rs `create2_deploy_calldata` is `salt(32) ‖ initcode`,
 * and the address CREATE2 gives that salt and initcode must be the pinned
 * helper's (tx.rs `swap_helper_address`). That binds the initcode by its
 * hash without carrying its bytes, so no other contract deploys this way.
 */
function isSwapHelperDeploy(data) {
  if (typeof data !== 'string' || !/^0x[0-9a-f]*$/.test(data) || data.length <= 2 + 64 || data.length % 2 !== 0) return false;
  try {
    const salt = `0x${data.slice(2, 66)}`;
    const initcode = `0x${data.slice(66)}`;
    return lower(getCreate2Address(CONTRACTS.CREATE2_DEPLOYER, salt, keccak256(initcode))) === CONTRACTS.SWAP_HELPER;
  } catch {
    return false;
  }
}

/** A transaction's most network fee, in wei. */
function feeOf(tx) {
  const price = tx.maxFeePerGas ?? tx.gasPrice ?? 0n;
  return BigInt(tx.gasLimit ?? 0n) * BigInt(price);
}

const refuse = (message) => ({ ok: false, message });
const ALLOW = Object.freeze({ ok: true });

/**
 * @param {object} [deps]
 * @param {() => {capPlur: bigint, windowSeconds: number}|null} [deps.getRefillCap]
 *   the standing refill cap the user set in the approvals panel, or null
 * @param {(call: {to: string, data: string}) => Promise<string>} [deps.ethCall]
 *   an `eth_call` on Gnosis, answering its hex result
 * @param {() => number} [deps.now]
 * @param {{load: () => Array<{at: number, plur: string}>|null, save: (entries: Array<{at: number, plur: string}>) => boolean}} [deps.refillStore]
 *   where Ant's refills are kept with the profile, so a relaunch doesn't
 *   start a fresh weekly allowance; `load` answers null when it can't tell
 */
function createNodeSpendPolicy({ getRefillCap = () => null, ethCall = null, now = () => Date.now(), refillStore = null } = {}) {
  // The approved operations, by id: each budget's ceilings and what was
  // broadcast against them, and whether its write is the one running now.
  const operations = new Map();
  // Ant's refills outside an operation: { at, plur }, restored from the
  // profile before the first refill is admitted.
  let refills = null;

  /** The refills this profile recorded, or null when they can't be read. */
  function loadRefills() {
    if (refills) return refills;
    if (!refillStore) {
      refills = [];
      return refills;
    }
    try {
      const saved = refillStore.load();
      if (saved === null) return null;
      refills = (Array.isArray(saved) ? saved : [])
        .filter((entry) => Number.isFinite(entry?.at) && typeof entry?.plur === 'string' && /^\d{1,40}$/.test(entry.plur))
        .map((entry) => ({ at: entry.at, plur: BigInt(entry.plur) }));
      return refills;
    } catch {
      return null;
    }
  }

  function saveRefills(next) {
    if (!refillStore) return true;
    try {
      return refillStore.save(next.map((entry) => ({ at: entry.at, plur: entry.plur.toString() }))) !== false;
    } catch {
      return false;
    }
  }

  /**
   * An operation the user approved, with its ceilings: `wallet` (the node
   * wallet that pays), `swapXdaiWei`, `gasWei`, `storagePlur`,
   * `depositPlur` (bigints), `chequebook` (the deposit's destination, or
   * null before one exists), and the batch: `batch.action` ('buy' or
   * 'extend'), `batch.depth` (the depth the payment is computed at: the new
   * batch's, or the extended batch's current one), `batch.newDepth` (an
   * extension's resize, or null), `batch.perChunk` (the approved per-chunk
   * balance), `batch.batchId`, `batch.immutable`. Replaces an earlier
   * budget under the same id, keeping what was spent.
   */
  function open(opId, budget) {
    const before = operations.get(opId);
    operations.set(opId, {
      ...budget,
      opId,
      wallet: lower(budget.wallet),
      chequebook: lower(budget.chequebook),
      spent: before?.spent ?? { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n },
      active: true,
    });
  }

  /**
   * The operation's write is not running (it waits for funds, a new price,
   * or a retry): nothing counts against its budget meanwhile, so Ant's own
   * transactions then (a refill at its start) never spend it. What was
   * spent stays, for when `open` runs it again.
   */
  function pause(opId) {
    const op = operations.get(opId);
    if (op) op.active = false;
  }

  function close(opId) {
    const op = operations.get(opId);
    // Retired for good: a late release can't bring it back.
    if (op) op.retired = true;
    operations.delete(opId);
  }

  /**
   * What a finished buy may still spend: Ant settles its chequebook deposit
   * after the buy has answered. Only that: the remaining deposit, to
   * `chequebook` (or, unknown, one the factory deployed), and the remaining
   * fees; nothing else. The caller retires it (`close`) on settlement,
   * expiry, the node stopping or restarting, and shutdown; it closes itself
   * once the deposit is spent. A write's own budget for the same wallet is
   * always chosen first.
   */
  function openSettlement(id, { wallet, chequebook = null, depositPlur, gasWei }) {
    if (!(depositPlur > 0n)) return;
    operations.set(id, {
      opId: id,
      settlement: true,
      active: true,
      wallet: lower(wallet),
      chequebook: lower(chequebook),
      swapXdaiWei: 0n,
      storagePlur: 0n,
      depositPlur,
      gasWei,
      batch: null,
      exactDeposit: false,
      spent: { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n },
    });
  }

  /** Whether operation `opId`'s deposit transfer went out only uncertainly. */
  function depositUncertain(opId) {
    return operations.get(opId)?.depositUncertain === true;
  }

  async function isFactoryChequebook(address) {
    if (!ethCall) return false;
    try {
      const word = await ethCall({
        to: CONTRACTS.CHEQUEBOOK_FACTORY,
        data: `0x${SELECTORS.deployedContracts}${getAddress(address).slice(2).toLowerCase().padStart(64, '0')}`,
      });
      return typeof word === 'string' && BigInt(word) === 1n;
    } catch {
      return false;
    }
  }

  /** What the cap leaves this window, or null when the record can't be read. */
  function refillRoom(cap) {
    const recorded = loadRefills();
    if (!recorded) return null;
    const since = now() - cap.windowSeconds * 1000;
    const used = recorded.filter((entry) => entry.at > since).reduce((sum, entry) => sum + entry.plur, 0n);
    return cap.capPlur - used;
  }

  async function screenInOperation(op, tx, what) {
    const fee = feeOf(tx);
    if (op.spent.gasWei + fee > op.gasWei) return refuse('The network fee is above what was approved');
    const remaining = (name) => op[name] - op.spent[name];
    const spend = { gasWei: fee };
    // A swap let out: its hash, so the setup service can look up its receipt
    // when Ant's answer doesn't say how it ended. A transfer likewise.
    let swapHash = null;
    let transferHash = null;
    const { batch } = op;
    switch (what.kind) {
      case 'swap':
        if (what.recipient !== op.wallet) return refuse('The swap pays someone else');
        if (what.xdaiWei > remaining('swapXdaiWei')) return refuse('The swap is above what was approved');
        spend.swapXdaiWei = what.xdaiWei;
        swapHash = typeof tx.hash === 'string' ? tx.hash : null;
        break;
      case 'approve':
        if (what.spender !== CONTRACTS.POSTAGE) return refuse('An allowance to another contract');
        if (what.bzzPlur > remaining('storagePlur')) return refuse('The storage payment is above what was approved');
        break;
      case 'create-batch': {
        if (batch?.action !== 'buy') return refuse('No storage purchase was approved');
        if (what.owner !== op.wallet) return refuse('The storage would belong to someone else');
        if (what.depth !== batch.depth || what.immutable !== batch.immutable) return refuse('Not the storage that was approved');
        if (what.perChunk > batch.perChunk) return refuse('The storage price is above what was approved');
        const cost = what.perChunk * 2n ** BigInt(what.depth);
        if (cost > remaining('storagePlur')) return refuse('The storage payment is above what was approved');
        spend.storagePlur = cost;
        break;
      }
      case 'top-up': {
        if (batch?.action !== 'extend' || what.batchId !== batch.batchId) return refuse('Not the storage that was approved');
        if (what.perChunk > batch.perChunk) return refuse('The storage price is above what was approved');
        const cost = what.perChunk * 2n ** BigInt(batch.depth);
        if (cost > remaining('storagePlur')) return refuse('The storage payment is above what was approved');
        spend.storagePlur = cost;
        break;
      }
      case 'increase-depth':
        if (batch?.action !== 'extend' || what.batchId !== batch.batchId || what.depth !== batch.newDepth) {
          return refuse('Not the resize that was approved');
        }
        break;
      case 'transfer': {
        // A chosen-amount deposit is one transfer of exactly that amount; any
        // other (Ant's own refill while the write waits for its lock) is not it.
        if (op.exactDeposit && (what.bzzPlur !== op.depositPlur || op.spent.depositPlur > 0n)) {
          return refuse('Not the deposit that was approved');
        }
        if (what.bzzPlur > remaining('depositPlur')) return refuse('The deposit is above what was approved');
        const destination = op.chequebook
          ? what.recipient === op.chequebook
          : await isFactoryChequebook(what.recipient);
        if (!destination) return refuse('The deposit goes somewhere else');
        // Retired while the factory was asked: nothing of it is approved now.
        if (op.retired || operations.get(op.opId) !== op) return refuse('No purchase was approved');
        spend.depositPlur = what.bzzPlur;
        transferHash = typeof tx.hash === 'string' ? tx.hash : null;
        break;
      }
      case 'helper-deploy':
      case 'chequebook-deploy':
      case 'cash-cheque':
      case 'withdraw':
        // A settlement budget pays its deposit and nothing else.
        if (op.settlement && what.kind !== 'chequebook-deploy') return refuse('Only the purchase\'s settlement deposit is still approved');
        break;
      default:
        return refuse('A transaction Freedom does not recognise');
    }
    if (op.settlement && !['transfer', 'chequebook-deploy'].includes(what.kind)) {
      return refuse('Only the purchase\'s settlement deposit is still approved');
    }
    for (const [name, amount] of Object.entries(spend)) op.spent[name] += amount;
    if (swapHash) {
      (op.swapHashes ||= []).push(swapHash);
      // Told at once, before Ant's answer (which a quit or a node stop can
      // lose): the setup service keeps the wallet's swap from here.
      notifySwap({ type: 'admitted', kind: 'swap', opId: op.opId, wallet: op.wallet, hash: swapHash, xdaiWei: what.xdaiWei });
    }
    if (transferHash && !op.settlement) {
      // A top-up's transfer, the same way: its chequebook is held from here.
      notifySwap({ type: 'admitted', kind: 'transfer', opId: op.opId, wallet: op.wallet, hash: transferHash, chequebook: what.recipient, bzzPlur: what.bzzPlur });
    }
    // Settled: its deposit is spent, so nothing more passes; the caller
    // retires it.
    // Given back if the broadcast is refused or sends nothing (the bridge
    // calls it): only what may have gone out stays counted.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // Only while that same budget is live: one retired since (expired, a
      // node stop or restart, shutdown) stays retired.
      if (op.retired || operations.get(op.opId) !== op) return;
      for (const [name, amount] of Object.entries(spend)) op.spent[name] -= amount;
      if (swapHash) {
        op.swapHashes = (op.swapHashes || []).filter((hash) => hash !== swapHash);
        notifySwap({ type: 'released', kind: 'swap', opId: op.opId, wallet: op.wallet, hash: swapHash });
      }
      if (transferHash && !op.settlement) {
        notifySwap({ type: 'released', kind: 'transfer', opId: op.opId, wallet: op.wallet, hash: transferHash });
      }
    };
    // Sent, but its fate unknown (the bridge's uncertain reply): a balance
    // that grew can't confirm a deposit that went out like that.
    const markUncertain = () => {
      if (what.kind === 'transfer') {
        op.depositUncertain = true;
        // Told at once, so a record written at admission can't be settled
        // by a balance before the write's answer is handled.
        if (transferHash && !op.settlement) notifySwap({ type: 'uncertain', kind: 'transfer', opId: op.opId, wallet: op.wallet, hash: transferHash });
      }
    };
    // Sent, definitely (the chain took it): a top-up's transfer may now have
    // its balance evidence counted. Until then it has none.
    const markSent = () => {
      if (transferHash && !op.settlement) notifySwap({ type: 'sent', kind: 'transfer', opId: op.opId, wallet: op.wallet, hash: transferHash });
    };
    return { ok: true, release, markUncertain, markSent };
  }

  /**
   * Whether the bridge may broadcast `tx` (an ethers `Transaction`, signed),
   * `{ ok: true }` or `{ ok: false, message }`. What it lets through counts
   * against its budget at once, sent or not.
   */
  async function screen(tx) {
    const from = lower(tx.from);
    const what = classify(tx);
    if (what.kind === 'unknown') return refuse('A transaction Freedom does not recognise');
    // Only the operation whose write runs now: a paused one's budget is
    // never Ant's to spend on its own.
    const candidates = [...operations.values()].filter((candidate) => candidate.active && candidate.wallet === from);
    // A write's own budget first; then a settlement with deposit left (a
    // spent one stays only for a live release, and blocks nothing).
    const op =
      candidates.find((candidate) => !candidate.settlement) ??
      candidates.find((candidate) => candidate.settlement && candidate.spent.depositPlur < candidate.depositPlur);
    if (op) return screenInOperation(op, tx, what);
    if (feeOf(tx) > MAX_FREE_FEE_WEI) return refuse('The network fee is too high');
    switch (what.kind) {
      case 'chequebook-deploy':
      case 'cash-cheque':
      case 'withdraw':
        return ALLOW;
      case 'transfer': {
        const cap = getRefillCap();
        if (!cap) return refuse('No refill was approved for the chequebook');
        const room = refillRoom(cap);
        if (room === null) return refuse("Freedom can't read this week's refills");
        if (what.bzzPlur > room) return refuse("The refill is above the chequebook's refill cap");
        if (!(await isFactoryChequebook(what.recipient))) return refuse('The refill goes somewhere else');
        // Kept with the profile before it goes out: unrecorded, it isn't sent.
        const since = now() - cap.windowSeconds * 1000;
        const entry = { at: now(), plur: what.bzzPlur };
        const next = [...loadRefills().filter((recorded) => recorded.at > since), entry];
        if (!saveRefills(next)) return refuse("Freedom couldn't record the refill");
        refills = next;
        // A refill whose broadcast is refused, or sends nothing, is taken
        // off the record again.
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          const kept = (loadRefills() || []).filter((recorded) => recorded !== entry);
          if (saveRefills(kept)) refills = kept;
        };
        return { ok: true, release };
      }
      default:
        return refuse('No purchase was approved');
    }
  }

  function state() {
    return [...operations.entries()].map(([opId, op]) => ({ opId, wallet: op.wallet, spent: { ...op.spent } }));
  }

  /** The xBZZ Ant's own refills admitted at or after `since` (ms), as PLUR. */
  function refilledSince(since) {
    const recorded = loadRefills();
    if (!recorded) return null;
    return recorded.filter((entry) => entry.at >= since).reduce((sum, entry) => sum + entry.plur, 0n);
  }

  /** What operation `opId` has spent so far, or null. */
  function spent(opId) {
    const op = operations.get(opId);
    return op ? { ...op.spent } : null;
  }

  // Who hears of each swap let out (and given back): the setup service.
  const swapListeners = new Set();
  function notifySwap(event) {
    for (const listener of swapListeners) {
      try {
        listener(event);
      } catch {
        // A listener's failure is its own.
      }
    }
  }
  /** Hear of each swap let out, `{ type: 'admitted' | 'released', ... }`. */
  function subscribeSwaps(listener) {
    swapListeners.add(listener);
    return () => swapListeners.delete(listener);
  }

  /** The hashes of the swaps operation `opId` let out (not refused or unsent). */
  function swapHashes(opId) {
    return [...(operations.get(opId)?.swapHashes ?? [])];
  }

  return { open, pause, close, openSettlement, depositUncertain, screen, state, spent, swapHashes, subscribeSwaps, refilledSince };
}

/**
 * The refill record as the `antRefillLog` setting: in settings.json, which a
 * profile move carries along. `load` answers null when the settings can't be
 * read, and `save` false when they can't be written.
 */
function createRefillSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = (patch) => require('../settings-store').saveSettings(patch),
} = {}) {
  return {
    load() {
      try {
        const log = loadSettings()?.antRefillLog;
        return Array.isArray(log) ? log : [];
      } catch {
        return null;
      }
    },
    save(entries) {
      try {
        return saveSettings({ antRefillLog: entries }) !== false;
      } catch {
        return false;
      }
    },
  };
}

let shared = null;

/** The app's one policy, with the refill cap from the settings. */
function getNodeSpendPolicy() {
  if (!shared) {
    shared = createNodeSpendPolicy({
      getRefillCap: () => require('./refill-cap').readRefillCap(),
      // In settings.json, which moves with the profile (a deferred move
      // included), so the week's record goes wherever the profile does.
      refillStore: createRefillSettingsStore(),
      ethCall: async (call) => {
        const { result } = await require('../networks/chain-data').request(100, 'eth_call', [call, 'latest']);
        return result;
      },
    });
  }
  return shared;
}

module.exports = { CONTRACTS, SELECTORS, MAX_FREE_FEE_WEI, classify, createNodeSpendPolicy, createRefillSettingsStore, getNodeSpendPolicy };

/**
 * SAFE-3's gates against the real freedom-cored (freedom-core design 0016;
 * the SAFE-3 plan's point 12 and PR 10): every Safe flow main drives (a
 * Safe and a Ledger are always the core's), end to end through the binary
 * the build
 * pins, over a JSON-RPC stub with two distinct endpoints
 * (test/helpers/safe-chain-stub.js: one Gnosis behind both, so the core's
 * quorum of two agrees and its eight Safe reads are verified, and which
 * runs a deployment and an `execTransaction` as the factory and the Safe
 * check them).
 *
 * What runs is main's own (test/helpers/safe-core-world.js):
 * core-accounts.js, safe-transactions.js and core-sends.js,
 * core-messages.js, ledger-owners.js, approval-records.js,
 * the signers, the journal, payment history and the pending store's copy,
 * the page's requests, the core's relay and main's device and send steps,
 * main's chain data (the core's chain config, shell and drivers), and main's
 * Ledger relay and HID layer over a fake node-hid, the reference's Ledger
 * behind it (ledger.json's `typed-safe-tx` device, signing the live SafeTx).
 * Only Electron, identity-manager.js's reads of the
 * wallet list (from the core's vault-meta.json) and phones are stand-ins;
 * the approvals document is off (the chrome's own screens).
 *
 * - **Create:** `safe.create` writes the record (the core computes the
 *   address), reading no chain.
 * - **Status:** not deployed, read from both endpoints; the executor's
 *   balance and the activation's cost.
 * - **Deploy:** `safe.deploy`'s `{ send }` signed with its `executor-send`
 *   token at main's nonce and journaled; the factory deploys at the
 *   record's address with its owners and threshold; `safe.deployed` marks
 *   it on the receipt both endpoints give; the setup then reads unchanged.
 * - **Propose:** the wallet's own send prepared by the core ("Safe
 *   transaction #0"), approved and minted, proposed: the vault owner's
 *   signature, the core's proposal mark in `safe-pending.json`.
 * - **Sign, a Ledger owner:** through main's binding and relay, the
 *   reference's device signs the SafeTx's digest; no APDU outside its
 *   recording but the live fields.
 * - **Restart:** main's read-only copy of the pending store reloads the
 *   core's file and shows the same entry, the mark and both signatures with
 *   it; the board's, the mark survived the restart.
 * - **Execute:** the executor's send with the core's token, run by the
 *   stub's Safe with both owners' signatures at the Safe's nonce;
 *   `safe.executed` clears the entry.
 * - **Discard:** a proposed SafeTx discarded: nothing pending, no record.
 * - **A page's message:** `personal_sign` for a 1-of-2 Safe through the
 *   core's prompt: `safe.message_start` under the page, the vault owner's
 *   signature over the SafeMessage, the page's EIP-1271 signature.
 * - **A site's send:** the core reads the Safe before its prompt, which
 *   shows the SafeTx by its nonce; the `{ device }` recorded and proposed
 *   under the page; executed past the site's guard, the hash to the page.
 * - **A site's send as the core starts:** with the core's first chain
 *   configuration held, the send waits for it, unwritten; once it goes,
 *   the core reads the Safe and prompts. The core restarting meanwhile,
 *   the send fails, and the replacement never gets it.
 *
 * Skipped unless FREEDOM_CORED_PATH points at a build, or
 * FREEDOM_CORED_SAFE_TEST=1 asks for the binary `npm run core:download`
 * fetched (which must then be there), and the Ledger vectors are found
 * (test/helpers/ledger-vectors.js; FREEDOM_CORE_LEDGER_VECTORS names
 * freedom-core's `vectors` at the pinned commit, and a missing file then
 * fails the suite), e.g.
 *   FREEDOM_CORED_SAFE_TEST=1 FREEDOM_CORE_LEDGER_VECTORS=…/freedom-core/vectors \
 *     npx jest src/main/wallet/safe/safe-core.integration
 */

const mockWorld = {};
require('../../../../test/helpers/safe-core-world').mockSafeCoreModules(mockWorld);
const { approvingPanel } = require('../../../../test/helpers/approving-wallet-approvals');

const fs = require('fs');
const path = require('path');
const { Wallet, TypedDataEncoder, getAddress, hashMessage, recoverAddress, parseEther } = require('ethers');
const {
  LEDGER_INDEX,
  PHONE_INDEX,
  createPageRelay,
  pageHarness,
  phonePanel,
  phoneSignature,
  relayedTypedData,
  restartCore,
  startSafeCoreWorld,
  until,
} = require('../../../../test/helpers/safe-core-world');
const { SAFE_TX_TYPES, startSafeChainStub } = require('../../../../test/helpers/safe-chain-stub');
const { ledgerVectors, ledgerVectorsRequired } = require('../../../../test/helpers/ledger-vectors');
const { deviceKey } = require('../../../../test/helpers/ledger-reference-device');

const required = process.env.FREEDOM_CORED_SAFE_TEST === '1';
const binary =
  process.env.FREEDOM_CORED_PATH || (required ? require('../../core/cored-binary').getCoredBinaryPath() : null);
if (required && !fs.existsSync(binary)) {
  throw new Error('FREEDOM_CORED_SAFE_TEST=1 needs freedom-cored: run npm run core:download');
}
const vectors = ledgerVectors('ledger.json');
if (ledgerVectorsRequired && !vectors) throw new Error('FREEDOM_CORE_LEDGER_VECTORS names no ledger.json');
const skipped = !binary
  ? 'no freedom-cored: set FREEDOM_CORED_PATH or FREEDOM_CORED_SAFE_TEST=1'
  : !vectors
    ? 'no Ledger vectors: set FREEDOM_CORE_LEDGER_VECTORS'
    : null;
const describeIfReady = skipped ? (name, fn) => describe.skip(`${name} (skipped: ${skipped})`, fn) : describe;

// A real core reads its chain on real timers; main waits for receipts.
jest.setTimeout(120_000);

// The vault's phrase: not the reference Ledger's (abandon), so no vault
// account is the Ledger's.
const MNEMONIC = 'test test test test test test test test test test test junk';
const PASSWORD = 'Freedom-Safe-Gates-2026!';
const LEDGER_CASE = 'typed-safe-tx';
const SITE = `bzz://${'5a'.repeat(32)}`;
const PHONE_SITE = `bzz://${'6b'.repeat(32)}`;
// The phone owner's key, as the scripted phone holds it, and another.
const PHONE = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const OTHER = new Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const ZERO = '0x0000000000000000000000000000000000000000';

// The eight setup reads of a Safe (fc-safe reads.rs), as one endpoint gets them.
const EIGHT = [
  'eth_getCode',
  'eth_getStorageAt:0x0000000000000000000000000000000000000000000000000000000000000000',
  'eth_call:0xa0e67e2b',
  'eth_call:0xe75235b8',
  'eth_getStorageAt:0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8',
  'eth_getStorageAt:0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5',
  'eth_call:0xcc2f8452',
  'eth_call:0xaffed0e0',
].sort();

/** Each endpoint's reads of the Safe at `address` among `calls`, sorted. */
function safeReads(calls, address) {
  const byEndpoint = new Map();
  for (const call of calls) {
    const first = call.params?.[0];
    const to = typeof first === 'string' ? first : first?.to;
    if (typeof to !== 'string' || to.toLowerCase() !== address.toLowerCase()) continue;
    const detail =
      call.method === 'eth_call'
        ? `:${first.data.slice(0, 10)}`
        : call.method === 'eth_getStorageAt'
          ? `:${call.params[1]}`
          : '';
    if (!byEndpoint.has(call.endpoint)) byEndpoint.set(call.endpoint, []);
    byEndpoint.get(call.endpoint).push(call.method + detail);
  }
  for (const reads of byEndpoint.values()) reads.sort();
  return byEndpoint;
}

/** Each method main writes to the world's core from now on, by either of the client's sends. */
function recordWrites() {
  const written = [];
  for (const name of ['request', 'requestTo']) {
    const send = mockWorld.client[name].bind(mockWorld.client);
    mockWorld.client[name] = (...args) => {
      written.push(name === 'request' ? args[0] : args[1]);
      return send(...args);
    };
  }
  return written;
}

const hashOf = (safeAddress, safeTx) =>
  TypedDataEncoder.hash({ chainId: 100, verifyingContract: getAddress(safeAddress) }, SAFE_TX_TYPES, safeTx);

describeIfReady('SAFE-3 gates: Safes on the real freedom-cored over two endpoints', () => {
  const world = mockWorld;
  let stub;
  let ledger;
  // The two Safes: A, 1 of the vault's two accounts; B, 2 of those two and
  // the Ledger.
  let safeA;
  let safeB;
  // Modules, loaded once the world is mocked.
  let service;
  let transactions;
  let records;
  let pendingStore;
  let vaultBackend;

  beforeAll(async () => {
    stub = startSafeChainStub();
    const c = vectors.cases.find((one) => one.id === LEDGER_CASE);
    ledger = { path: c.record.path, address: deviceKey(c.record.path).address };
    expect(ledger.address).toBe(getAddress(c.record.address));
    service = require('./core-accounts');
    transactions = require('./safe-transactions');
    records = require('./approval-records');
    pendingStore = require('./pending-store');
    ({ vaultBackend } = require('../../core/vault-backend'));
    createPageRelay(world);
    await startSafeCoreWorld(world, {
      binary,
      urls: stub.urls,
      fetch: stub.fetch,
      mnemonic: MNEMONIC,
      password: PASSWORD,
      ledger,
      vectors,
      phone: PHONE.address,
    });
  });

  afterAll(async () => {
    await world.stop?.();
  });

  afterEach(() => {
    // The core it started, no fault logged, no APDU off the recording.
    expect(world.exits).toEqual([]);
    expect(world.client.current?.child?.pid).toBe(world.pid);
    expect(world.errors).toEqual([]);
    if (world.device) expect(world.device.unrecorded).toEqual([]);
  });

  test("the hello: safe3 declared and taken; vault_meta and safe_pending the core's", () => {
    expect(world.hello.safe3).toBe(true);
    expect(world.hello.store_moved).toEqual(expect.arrayContaining(['vault_meta', 'safe_pending']));
    expect(world.hello.capabilities).toEqual(
      expect.arrayContaining(['safe.create', 'safe.status', 'safe.deploy', 'safe.propose', 'safe.execute'])
    );
  });

  test('create: safe.create writes each record, the core computing its address, and reads no chain', async () => {
    const before = stub.calls.length;
    safeA = await service.createSafeAccount({ name: 'Joint A', ownerIndexes: [0, 1], threshold: 1 });
    safeB = await service.createSafeAccount({ name: 'Joint B', ownerIndexes: [0, 1, LEDGER_INDEX], threshold: 2 });
    expect(stub.calls.length).toBe(before);
    for (const [safe, owners, threshold] of [
      [safeA, [0, 1], 1],
      [safeB, [0, 1, LEDGER_INDEX], 2],
    ]) {
      expect(safe).toMatchObject({ type: 'safe', owners, threshold });
      expect(safe.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(world.record(safe.index)).toMatchObject({ address: safe.address, owners, threshold });
    }
    expect(safeA.address).not.toBe(safeB.address);
  });

  test("status before activation: not deployed, from both endpoints' reads; the executor's balance and the cost", async () => {
    const before = stub.calls.length;
    const status = await service.getSafeStatus(safeB.index);
    expect(status).toMatchObject({
      deployed: false,
      chainId: 100,
      executorIndex: 0,
      executorAddress: world.accounts[0].address,
      needsFunds: false,
    });
    expect(BigInt(status.executorBalance)).toBe(parseEther('1'));
    expect(BigInt(status.estimatedCost)).toBeGreaterThan(0n);
    const codeReads = stub.calls.slice(before).filter((c) => c.method === 'eth_getCode');
    expect(new Set(codeReads.map((c) => c.endpoint))).toEqual(new Set([0, 1]));
    expect(codeReads.every((c) => getAddress(c.params[0]) === getAddress(safeB.address))).toBe(true);
  });

  test("activation: safe.deploy's send signed with its token at main's nonce; the factory deploys the record's Safe; safe.deployed marks it on both endpoints' receipt", async () => {
    for (const safe of [safeA, safeB]) {
      const before = stub.calls.length;
      const result = await service.activateSafe(safe.index, {});
      expect(result).toMatchObject({ safeAddress: safe.address });
      expect(result.hash).toMatch(/^0x[0-9a-f]{64}$/);
      // The factory's own address for the core's calldata is the record's,
      // with its owners and threshold.
      const deployed = stub.deployments.find((d) => d.address === getAddress(safe.address));
      expect(deployed).toMatchObject({
        owners: safe.owners.map((index) => getAddress(world.record(index).address)),
        threshold: safe.threshold,
      });
      expect(String(deployed.saltNonce)).toBe(String(world.record(safe.index).saltNonce));
      // Sent by the executor, signed by the vault's first account.
      const sent = stub.sent.find((tx) => tx.hash === result.hash);
      expect(sent.from).toBe(world.accounts[0].address);
      // The receipt read from both endpoints, then the mark.
      const receipts = stub.calls.slice(before).filter((c) => c.method === 'eth_getTransactionReceipt' && c.params[0] === result.hash);
      expect(new Set(receipts.map((c) => c.endpoint))).toEqual(new Set([0, 1]));
      expect(world.stored(safe.index).deployed).toEqual({ 100: { verified: true } });
      expect(world.record(safe.index).deployed?.[100]).toBe(true);
    }
    const status = await service.getSafeStatus(safeB.index);
    expect(status).toMatchObject({ deployed: true });
    expect(status.setup).toMatchObject({ state: 'unchanged' });
  });

  // The wallet's own send from B, and its SafeTx, as the board names it.
  const recipient = Wallet.createRandom().address;
  const sendValue = parseEther('0.25').toString();
  let proposed;

  test("the wallet's own send: the core prepares the SafeTx (Safe transaction #0), its approval in the window's panel mints it, safe.propose writes the entry with the core's mark", async () => {
    // Locked, so no vault owner signs as it is proposed: the Ledger signs first.
    await vaultBackend.lock();
    const request = { tx: { to: recipient, value: sendValue, data: '0x' }, chainId: 100 };
    const panel = approvingPanel();
    const second = await transactions.confirmSafeSend({ sender: null, safeIndex: safeB.index, request, approvals: panel });
    expect(panel.asked.map((asked) => asked.payload.safeTx.nonce)).toEqual([0]);
    expect(second).toMatchObject({ approved: true });
    expect(typeof second.token).toBe('string');
    // The user's decision, recorded for exactly that SafeTx (PR 6).
    const safeTx = {
      to: getAddress(recipient),
      value: sendValue,
      data: '0x',
      operation: 0,
      safeTxGas: '0',
      baseGas: '0',
      gasPrice: '0',
      gasToken: ZERO,
      refundReceiver: ZERO,
      nonce: 0,
    };
    const safeTxHash = hashOf(safeB.address, safeTx);
    expect(records.recordFor(safeB.index)).toMatchObject({ hash: safeTxHash });
    const state = await transactions.proposeSafeSend({
      safeIndex: safeB.index,
      tx: request.tx,
      chainId: 100,
      display: { asset: null, toAddress: recipient, amount: sendValue },
      authorization: { confirmation: second.token },
    });
    expect(state).toMatchObject({ safeIndex: safeB.index, safeTxHash, threshold: 2, collected: 0, proposed: true });
    // The core's file: the entry, with its proposal mark; main's copy is it.
    const file = JSON.parse(fs.readFileSync(path.join(world.root, 'safe-pending.json'), 'utf8'));
    const entry = file[String(safeB.index)];
    expect(entry).toMatchObject({ safeTxHash, safeAddress: safeB.address, threshold: 2, signatures: [] });
    expect(entry.coreProposal).toMatchObject({ safeTxHash });
    expect(pendingStore.getPending(safeB.index)).toMatchObject({ safeTxHash, coreProposal: { safeTxHash } });
    proposed = { safeTx, safeTxHash };
  });

  test("a Ledger owner signs it: main's binding of the entry's fields under its record, main's relay, the reference's device signing the SafeTx's digest", async () => {
    const played = world.device.play(LEDGER_CASE, { sign: () => proposed.safeTxHash });
    expect(played.record.path).toBe(ledger.path);
    const state = await transactions.signSafePending(safeB.index, LEDGER_INDEX, { safeTxHash: proposed.safeTxHash });
    expect(state).toMatchObject({ safeTxHash: proposed.safeTxHash, collected: 1, threshold: 2, status: 'awaiting' });
    expect(state.owners.find((owner) => owner.index === LEDGER_INDEX)).toMatchObject({ signed: true });
    // The device saw the live SafeTx field by field, and signed its digest.
    expect(world.device.ruled.length).toBeGreaterThan(0);
    expect(world.device.translated).toEqual([]);
    const signature = pendingStore.getPending(safeB.index).signatures.find((sig) => getAddress(sig.signer) === ledger.address);
    expect(recoverAddress(proposed.safeTxHash, signature.data)).toBe(ledger.address);
    await until(() => world.relay.stats().parents === 0, 'the relay to let go of the Ledger');
  });

  test('a vault owner signs from the board once unlocked: the threshold is met', async () => {
    await vaultBackend.unlock(PASSWORD);
    const state = await transactions.signSafePending(safeB.index, 0, { safeTxHash: proposed.safeTxHash });
    expect(state).toMatchObject({ safeTxHash: proposed.safeTxHash, collected: 2, threshold: 2 });
    expect(state.owners.filter((owner) => owner.signed).map((owner) => owner.index).sort()).toEqual([0, LEDGER_INDEX]);
  });

  test("restart: main's read-only copy reloads the file the core wrote and shows the same entry; the board's mark held across the restart", async () => {
    const before = JSON.parse(JSON.stringify(pendingStore.getPending(safeB.index)));
    const file = fs.readFileSync(path.join(world.root, 'safe-pending.json'), 'utf8');
    await restartCore(world);
    expect(world.hello.safe3).toBe(true);
    await pendingStore.ready;
    // The copy: the core's entry as written, signatures and mark.
    expect(pendingStore.listPendingIndexes()).toEqual([safeB.index]);
    expect(pendingStore.getPending(safeB.index)).toEqual(before);
    // Reading it changed nothing.
    expect(fs.readFileSync(path.join(world.root, 'safe-pending.json'), 'utf8')).toBe(file);
    expect(await transactions.getSafeSendState(safeB.index)).toMatchObject({
      safeTxHash: proposed.safeTxHash,
      collected: 2,
      proposed: true,
    });
  });

  test("execute: the executor's send signed with the core's token, the Safe runs it with the Ledger's and the vault owner's signatures at its nonce; safe.executed clears the entry", async () => {
    stub.setBalance(recipient, 0n);
    const result = await transactions.executeSafePending(safeB.index, { safeTxHash: proposed.safeTxHash });
    const executed = stub.executions.at(-1);
    expect(executed).toMatchObject({ safe: getAddress(safeB.address), safeTxHash: proposed.safeTxHash, ok: true });
    expect(executed.owners.map((owner) => owner.toLowerCase()).sort()).toEqual(
      [ledger.address, world.accounts[0].address].map((owner) => owner.toLowerCase()).sort()
    );
    expect(executed.executor).toBe(world.accounts[0].address);
    expect(stub.balanceOf(recipient)).toBe(BigInt(sendValue));
    expect(stub.safeAt(safeB.address).nonce).toBe(1);
    expect(result).toBeTruthy();
    expect(await transactions.getSafeSendState(safeB.index)).toBeNull();
    expect(pendingStore.getPending(safeB.index)).toBeNull();
    expect(records.recordFor(safeB.index)).toBeNull();
  });

  test('discard: a proposed SafeTx discarded leaves nothing pending and drops its record', async () => {
    const request = { tx: { to: recipient, value: '1', data: '0x' }, chainId: 100 };
    const panel = approvingPanel();
    const { token } = await transactions.confirmSafeSend({ sender: null, safeIndex: safeB.index, request, approvals: panel });
    expect(panel.asked.map((asked) => asked.payload.safeTx.nonce)).toEqual([1]);
    const state = await transactions.proposeSafeSend({
      safeIndex: safeB.index,
      tx: request.tx,
      chainId: 100,
      display: { asset: null, toAddress: recipient, amount: '1' },
      authorization: { confirmation: token },
    });
    // Unlocked: both vault owners signed as it was proposed.
    expect(state).toMatchObject({ collected: 2, threshold: 2, proposed: true });
    expect(state.owners.filter((owner) => owner.signed).map((owner) => owner.index)).toEqual([0, 1]);
    const sentBefore = stub.sent.length;
    await transactions.cancelSafeSend(safeB.index, { safeTxHash: state.safeTxHash });
    expect(await transactions.getSafeSendState(safeB.index)).toBeNull();
    expect(pendingStore.getPending(safeB.index)).toBeNull();
    expect(records.recordFor(safeB.index)).toBeNull();
    expect(stub.sent.length).toBe(sentBefore);
    expect(stub.safeAt(safeB.address).nonce).toBe(1);
  });

  // Main's #1086 on cored 0.44.0 (freedom-core #664): the core sets a
  // damaged pending file aside and names it in the board's own answer,
  // which main keeps for the run, for the wallet's notice.
  test("a damaged safe-pending.json: the core sets it aside, and the board's answer names it", async () => {
    const file = path.join(world.root, 'safe-pending.json');
    fs.writeFileSync(file, '{ not json');
    await restartCore(world);
    await pendingStore.ready;
    expect(transactions.getPendingSetAside()).toBeNull();
    expect(await transactions.getAllSafeSendStates()).toEqual([]);
    expect(transactions.getPendingSetAside()).toBe('safe-pending.json.unreadable');
    expect(fs.readFileSync(path.join(world.root, 'safe-pending.json.unreadable'), 'utf8')).toBe('{ not json');
    expect(pendingStore.listPendingIndexes()).toEqual([]);
  });

  // One page harness for the describes below that need a page.
  let sharedHarness = null;
  const harness = () => (sharedHarness ??= pageHarness(world));

  // A Safe's phone owner (freedom-core design 0016, "Phone owners"; 0012's
  // "A Safe owner's job"; cored 0.35.0; the phone-owners plan's P2): the
  // core's step opens a phone job bound to the SafeTx or SafeMessage, main
  // checks the core's request against its own before the panel gets it
  // (phone-owners.js), main's bridge relays it, and a scripted phone answers
  // as a wallet would, through main's `phone:*` handlers. Safe C:
  // the vault's first account, the phone and the Ledger, 2 of 3.
  describe("a phone owner, through the core's job, main's binding and bridge, and a scripted phone", () => {
    let panel;
    let safeC;
    let messages;
    // What main sent the core from here on, and the scripted core's edits of
    // its answers, by method.
    const calls = [];
    const scripts = new Map();
    const callsOf = (method) => calls.filter((call) => call.method === method);
    const lower = (address) => address.toLowerCase();
    const phoneSigned = (safeIndex) =>
      pendingStore.getPending(safeIndex)?.signatures.find((sig) => getAddress(sig.signer) === PHONE.address) ?? null;

    function watchCore() {
      for (const name of ['request', 'requestTo']) {
        const send = world.client[name].bind(world.client);
        world.client[name] = (...args) => {
          const [method, params] = name === 'request' ? args : args.slice(1);
          calls.push({ method, params });
          const script = scripts.get(method);
          return script ? send(...args).then(script) : send(...args);
        };
      }
    }

    /** A send from `safe` of `value` wei, confirmed and proposed: the vault owner signs as it is (unlocked). */
    async function propose(safe, value) {
      const to = Wallet.createRandom().address;
      const request = { tx: { to, value, data: '0x' }, chainId: 100 };
      const panel = approvingPanel();
      const { token } = await transactions.confirmSafeSend({ sender: null, safeIndex: safe.index, request, approvals: panel });
      const state = await transactions.proposeSafeSend({
        safeIndex: safe.index,
        tx: request.tx,
        chainId: 100,
        display: { asset: null, toAddress: to, amount: value },
        authorization: { confirmation: token },
      });
      return { ...state, to };
    }

    /** The phone owner's signature of `safeTxHash` asked from the board, and the request the chrome got for it. */
    async function askPhone(safeTxHash) {
      const seen = panel.requests().length;
      const signing = transactions.signSafePending(safeC.index, PHONE_INDEX, { safeTxHash });
      signing.catch(() => {});
      return { signing, request: await panel.request(seen) };
    }

    /** `promise`, or a failure after `ms`: a step that should have settled fails the test now, not at its timeout. */
    const within = (promise, ms = 10_000) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`not settled within ${ms} ms`)), ms).unref()),
      ]);

    /** The Safe free again: a vault owner's signature (already given) goes, not SAFE_BUSY. */
    async function expectFree(safeTxHash) {
      const state = await transactions.signSafePending(safeC.index, 0, { safeTxHash });
      expect(state).toMatchObject({ safeTxHash, collected: 1 });
    }

    beforeAll(async () => {
      if (!(await vaultBackend.status()).unlocked) await vaultBackend.unlock(PASSWORD);
      messages = require('./core-messages');
      panel = phonePanel(world);
      watchCore();
      safeC = await service.createSafeAccount({ name: 'Joint C', ownerIndexes: [0, PHONE_INDEX, LEDGER_INDEX], threshold: 2 });
      await service.activateSafe(safeC.index, {});
      expect(world.record(safeC.index).deployed?.[100]).toBe(true);
    });

    afterEach(async () => {
      scripts.clear();
      // A failed test's job still waiting: ended, so it holds no later test's Safe.
      const { endPhoneRelay } = require('../remote/bridge');
      for (const { jobId } of panel.requests()) await endPhoneRelay(jobId);
    });

    test("a pending SafeTx: the core's job for the phone owner, bound by main and relayed with Gnosis's descriptor; the phone's v 0/1 signature checked by the core, kept as v 27/28, and executed with the vault owner's", async () => {
      const proposed = await propose(safeC, '1000');
      expect(proposed).toMatchObject({ collected: 1, threshold: 2, proposed: true });
      const { safeTxHash } = proposed;
      const { signing, request } = await askPhone(safeTxHash);
      // The core's step for the phone owner, naming the chrome main relays to.
      expect(callsOf('safe.sign_owner').at(-1).params).toEqual({
        safe: safeC.index,
        owner: PHONE_INDEX,
        safe_tx_hash: safeTxHash,
        target: panel.id,
        // The Safe main expects to sign (freedom-core #702), which 0.48.0 checks.
        expect: { address: getAddress(safeC.address), kind: 'safe' },
      });
      // The core's request as it gave it: the owner's address and the SafeTx.
      expect(request).toMatchObject({
        jobId: expect.stringMatching(/^[0-9a-f]{32}$/),
        walletIndex: PHONE_INDEX,
        address: PHONE.address,
        method: 'eth_signTypedData_v4',
        chain: { chainId: '0x64' },
      });
      expect(request.params).toHaveLength(2);
      expect(getAddress(request.params[0])).toBe(PHONE.address);
      const typed = relayedTypedData(request);
      expect(typed.primaryType).toBe('SafeTx');
      expect(TypedDataEncoder.hash(typed.domain, { SafeTx: typed.types.SafeTx }, typed.message)).toBe(safeTxHash);
      expect(await panel.markSent(request.jobId)).toEqual({ allowed: true });
      const answer = phoneSignature(PHONE, request, { v01: true });
      expect(answer.slice(-2)).toMatch(/^0[01]$/);
      panel.respond(request.jobId, { result: answer });
      const state = await signing;
      expect(state).toMatchObject({ safeTxHash, collected: 2, threshold: 2 });
      expect(state.owners.filter((owner) => owner.signed).map((owner) => owner.index)).toEqual(
        expect.arrayContaining([0, PHONE_INDEX])
      );
      // The chrome's answer, from the chrome; the record's check reported.
      expect(callsOf('phone.result').at(-1).params).toMatchObject({ job: request.jobId, sender: panel.id });
      expect(world.addressChecks.at(-1)).toEqual([PHONE_INDEX, true]);
      // Kept as v 27/28, the same r and s.
      const kept = phoneSigned(safeC.index);
      expect(kept.data.slice(0, 130)).toBe(answer.slice(0, 130));
      expect(parseInt(kept.data.slice(130), 16)).toBe(parseInt(answer.slice(130), 16) + 27);
      expect(recoverAddress(safeTxHash, kept.data)).toBe(PHONE.address);
      // The Safe runs it with the phone's and the vault owner's signatures.
      stub.setBalance(proposed.to, 0n);
      await transactions.executeSafePending(safeC.index, { safeTxHash });
      const executed = stub.executions.at(-1);
      expect(executed).toMatchObject({ safe: getAddress(safeC.address), safeTxHash, ok: true });
      expect(executed.owners.map(lower).sort()).toEqual([PHONE.address, world.accounts[0].address].map(lower).sort());
      expect(stub.balanceOf(proposed.to)).toBe(1000n);
      expect(await transactions.getSafeSendState(safeC.index)).toBeNull();
    });

    describe('the next SafeTx', () => {
      let safeTxHash;

      beforeAll(async () => {
        ({ safeTxHash } = await propose(safeC, '2000'));
      });

      test("held while the phone's job waits: main's steps and the core's own answer SAFE_BUSY; the phone's refusal (4001) frees it, nothing kept", async () => {
        const { signing, request } = await askPhone(safeTxHash);
        await expect(transactions.cancelSafeSend(safeC.index, { safeTxHash })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
        await expect(transactions.executeSafePending(safeC.index, { safeTxHash })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
        await expect(transactions.signSafePending(safeC.index, 0, { safeTxHash })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
        // The core holds the Safe itself: a discard sent straight to it, past
        // main's step, is refused, and the entry stays.
        await expect(vaultBackend.safe.discard({ safe: safeC.index, safe_tx_hash: safeTxHash })).rejects.toMatchObject({
          code: 'SAFE_BUSY',
        });
        expect(pendingStore.getPending(safeC.index)).toMatchObject({ safeTxHash });
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: true });
        panel.respond(request.jobId, { error: { rpcCode: 4001, message: 'User rejected the request.' } });
        await expect(signing).rejects.toMatchObject({ code: 'REMOTE_USER_REJECTED' });
        expect(phoneSigned(safeC.index)).toBeNull();
        await expectFree(safeTxHash);
      });

      test('a signature from another key: the core refuses it (REMOTE_WRONG_ACCOUNT), the record reported unmatched, nothing kept, the Safe free', async () => {
        const { signing, request } = await askPhone(safeTxHash);
        await panel.markSent(request.jobId);
        panel.respond(request.jobId, { result: phoneSignature(OTHER, request) });
        await expect(signing).rejects.toMatchObject({ code: 'REMOTE_WRONG_ACCOUNT' });
        expect(world.addressChecks.at(-1)).toEqual([PHONE_INDEX, false]);
        expect(phoneSigned(safeC.index)).toBeNull();
        await expectFree(safeTxHash);
      });

      test("an answer from another webContents, the chrome's included: ignored by main, the job still the panel's, whose answer then counts", async () => {
        const { signing, request } = await askPhone(safeTxHash);
        for (const other of [panel.id + 1, panel.chromeId]) {
          expect(await panel.markSent(request.jobId, other)).toEqual({ allowed: false });
          panel.respond(request.jobId, { result: phoneSignature(PHONE, request) }, other);
        }
        // Nothing of the job reached the chrome (PHN-3).
        expect(panel.toChrome).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(phoneSigned(safeC.index)).toBeNull();
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: true });
        panel.respond(request.jobId, { error: { rpcCode: 4001, message: 'User rejected the request.' } });
        await expect(signing).rejects.toMatchObject({ code: 'REMOTE_USER_REJECTED' });
        await expectFree(safeTxHash);
      });

      // A scripted core: its answer to safe.sign_owner edited on the way to
      // main, as a faulty core's would be. Main's binding refuses it before
      // the chrome gets a byte and ends the job as its own.
      test.each([
        ['another value', (typed) => ({ ...typed, message: { ...typed.message, value: '999' } }), null],
        ['another recipient', (typed) => ({ ...typed, message: { ...typed.message, to: OTHER.address } }), null],
        ['another Safe', (typed) => ({ ...typed, domain: { ...typed.domain, verifyingContract: OTHER.address } }), null],
        ['another owner address', (typed) => typed, OTHER.address],
      ])("the core's request with %s: refused before the chrome, the job ended in the core, the Safe free", async (_, edit, signer) => {
        let jobId = null;
        scripts.set('safe.sign_owner', (reply) => {
          const { request } = reply.phone;
          const typed = relayedTypedData(request);
          const edited = edit(typed);
          jobId = reply.phone.job;
          const params = [signer ?? request.params[0], typeof request.params[1] === 'string' ? JSON.stringify(edited) : edited];
          return { ...reply, phone: { ...reply.phone, request: { ...request, params } } };
        });
        const seen = panel.requests().length;
        // Relayed after all (a binding that let it through): refused at once,
        // so the test fails now, not at its timeout.
        let watching = true;
        const watch = (async () => {
          while (watching) {
            const relayed = panel.requests()[seen];
            if (relayed) return panel.respond(relayed.jobId, { error: { rpcCode: 4001, message: 'relayed' } });
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        })();
        try {
          await expect(transactions.signSafePending(safeC.index, PHONE_INDEX, { safeTxHash })).rejects.toThrow(
            "The identity core's request isn't the one approved, so the phone wasn't asked"
          );
        } finally {
          watching = false;
          await watch;
        }
        expect(panel.requests()).toHaveLength(seen);
        // Main's own end of the job, as the shell.
        expect(callsOf('phone.result').at(-1).params).toEqual({
          job: jobId,
          sender: panel.id,
          error: { code: 'REMOTE_USER_CANCELLED' },
        });
        expect(phoneSigned(safeC.index)).toBeNull();
        scripts.clear();
        await expectFree(safeTxHash);
      });

      test("main's backstop (the job's expires_in_ms, scripted short): the QR closed, REMOTE_TIMEOUT, the Safe free; the late answer kept by no one", async () => {
        scripts.set('safe.sign_owner', (reply) => ({ ...reply, phone: { ...reply.phone, expires_in_ms: 400 } }));
        const { signing, request } = await askPhone(safeTxHash);
        await panel.markSent(request.jobId);
        await expect(within(signing)).rejects.toMatchObject({ code: 'REMOTE_TIMEOUT' });
        expect(panel.aborts()).toContain(request.jobId);
        await expectFree(safeTxHash);
        // The phone answers late: main has no job for it, and the core none open.
        const late = phoneSignature(PHONE, request);
        panel.respond(request.jobId, { result: late });
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: false });
        await expect(vaultBackend.phone.result({ job: request.jobId, sender: panel.id, result: late })).rejects.toThrow();
        expect(phoneSigned(safeC.index)).toBeNull();
      });

      // Codex r1 on #1403: a scripted core that relays the right request,
      // takes the phone's valid signature, and answers another SafeTx's
      // state. Main refuses that state: the board's cache keeps this SafeTx,
      // and the phone's address check isn't reported matched by it.
      test("a faulty core's state after the phone's valid signature (another SafeTx's): refused, the board's cache unchanged, no address check", async () => {
        const coreSends = require('./core-sends');
        const other = '0x' + 'ab'.repeat(32);
        const checks = world.addressChecks.length;
        const cached = coreSends.cachedState(safeC.index);
        expect(cached).toMatchObject({ safeTxHash });
        scripts.set('phone.result', (reply) =>
          reply?.state ? { ...reply, state: { ...reply.state, safeTxHash: other } } : reply
        );
        const { signing, request } = await askPhone(safeTxHash);
        await panel.markSent(request.jobId);
        panel.respond(request.jobId, { result: phoneSignature(PHONE, request) });
        await expect(within(signing)).rejects.toThrow("The identity core answered no state for the phone's signature");
        expect(callsOf('phone.result').at(-1).params).toMatchObject({ job: request.jobId, sender: panel.id });
        expect(world.addressChecks).toHaveLength(checks);
        expect(coreSends.cachedState(safeC.index)).toEqual(cached);
        // The core kept the signature on this SafeTx (only its answer was
        // substituted): main's copy of the core's file shows it there.
        expect(pendingStore.getPending(safeC.index)).toMatchObject({ safeTxHash });
        expect(phoneSigned(safeC.index)).not.toBeNull();
      });

      // Codex r2 on #1403: the phone signed already, so the core answers
      // safe.sign_owner with the board's state itself (no job); a scripted
      // core substitutes another SafeTx's or Safe's state, or neither a job
      // nor a state. Refused, nothing relayed, the board's cache unchanged.
      test.each([
        ['another SafeTx', (state) => ({ ...state, safeTxHash: '0x' + 'ab'.repeat(32) })],
        ["another Safe's", (state) => ({ ...state, safeIndex: safeA.index })],
        ['neither a job nor a state', () => ({ ok: true })],
      ])("a faulty core's answer to safe.sign_owner itself, the phone signed already (%s): refused, nothing relayed, the cache unchanged", async (_, edit) => {
        const coreSends = require('./core-sends');
        expect(phoneSigned(safeC.index)).not.toBeNull();
        const cached = coreSends.cachedState(safeC.index);
        const checks = world.addressChecks.length;
        const seen = panel.requests().length;
        let genuine = null;
        scripts.set('safe.sign_owner', (reply) => {
          genuine = reply;
          return edit(reply);
        });
        await expect(transactions.signSafePending(safeC.index, PHONE_INDEX, { safeTxHash })).rejects.toThrow(
          "The identity core answered no state for the phone's signature"
        );
        // The core's own answer was the state, this SafeTx's: no job opened.
        expect(genuine).toMatchObject({ safeIndex: safeC.index, safeTxHash });
        expect(genuine).not.toHaveProperty('phone');
        expect(panel.requests()).toHaveLength(seen);
        expect(world.addressChecks).toHaveLength(checks);
        expect(coreSends.cachedState(safeC.index)).toEqual(cached);
      });

      test('the SafeTx discarded once the phone is done: nothing pending', async () => {
        await transactions.cancelSafeSend(safeC.index, { safeTxHash });
        expect(pendingStore.getPending(safeC.index)).toBeNull();
      });
    });

    describe("a site's SafeMessage", () => {
      let env;
      let page;
      const safeMessageHash = (text) =>
        TypedDataEncoder.hash(
          { chainId: 100, verifyingContract: getAddress(safeC.address) },
          { SafeMessage: [{ name: 'message', type: 'bytes' }] },
          { message: hashMessage(text) }
        );

      /**
       * The page's personal_sign, approved: the vault owner signs, and the
       * board in the panel shows the phone owner unsigned. The phone owner
       * picked there (`{ action: 'sign', owner }`): main relays the core's
       * job to the window's phone panel. The approves' answers (`decided`,
       * `signing`) come once main's steps for them end. `viaSession`: the
       * phone owner signed at main's session layer instead
       * (core-messages.js `sign`, with main's token for the session), the
       * board left open. `on`: another tab of the site.
       */
      async function asking(text, { viaSession = false, on = page } = {}) {
        const asked = env.asking(on, 'personal_sign', ['0x' + Buffer.from(text, 'utf8').toString('hex'), safeC.address]);
        const shown = await asked.prompt();
        expect(shown).toMatchObject({ kind: 'eth.sign' });
        const decided = env.decide(shown.handle, true, {});
        const board = await asked.prompt(2);
        expect(board).toMatchObject({
          kind: 'eth.safe_message',
          view: { safe: { index: safeC.index }, collected: 1, threshold: 2, method: 'personal_sign' },
        });
        expect(board.view.owners.find((owner) => owner.index === PHONE_INDEX)).toMatchObject({ signed: false });
        // Main keeps the session's token: the panel never sees it.
        expect(JSON.stringify(board.view)).not.toMatch(/token/i);
        const session = messages.getSession(safeC.index);
        expect(session).toBeTruthy();
        const seen = panel.requests().length;
        const signing = viaSession
          ? messages.sign(safeC.index, PHONE_INDEX, session.token)
          : env.decide(board.handle, true, { action: 'sign', owner: PHONE_INDEX });
        signing.catch(() => {});
        return { asked, decided, board, signing, session, request: await panel.request(seen) };
      }

      beforeAll(async () => {
        env = harness();
        page = await env.connected(`${PHONE_SITE}/app`, safeC.index);
      });

      test("signed by the vault owner and the phone: the core's job bound to the page's SafeMessage, the page's EIP-1271 signature both owners', v 27/28", async () => {
        const text = 'freedom phone owner';
        const { asked, decided, signing, request } = await asking(text);
        expect(callsOf('safe.message_sign').at(-1).params).toEqual({
          safe: safeC.index,
          session: expect.any(String),
          owner: PHONE_INDEX,
          target: panel.id,
          expect: { address: getAddress(safeC.address), kind: 'safe' },
        });
        expect(request).toMatchObject({ method: 'eth_signTypedData_v4', address: PHONE.address, chain: { chainId: '0x64' } });
        expect(getAddress(request.params[0])).toBe(PHONE.address);
        const typed = relayedTypedData(request);
        expect(typed.primaryType).toBe('SafeMessage');
        expect(TypedDataEncoder.hash(typed.domain, { SafeMessage: typed.types.SafeMessage }, typed.message)).toBe(
          safeMessageHash(text)
        );
        await panel.markSent(request.jobId);
        panel.respond(request.jobId, { result: phoneSignature(PHONE, request, { v01: true }) });
        // The phone's signature completes the SafeMessage at its threshold:
        // the board ends, and the page gets both owners' signature.
        expect(await signing).toEqual({ ok: true });
        expect(world.addressChecks.at(-1)).toEqual([PHONE_INDEX, true]);
        expect(await decided).toEqual({ ok: true });
        const { result } = await asked.answer;
        expect(result).toMatch(/^0x[0-9a-f]{260}$/i);
        const parts = [result.slice(2, 132), result.slice(132)].map((hex) => `0x${hex}`);
        // Sorted by owner, as the Safe reads them, each v 27/28.
        expect(parts.map((part) => recoverAddress(safeMessageHash(text), part))).toEqual(
          [PHONE.address, world.accounts[0].address].sort((a, b) => (lower(a) < lower(b) ? -1 : 1))
        );
        expect(parts.map((part) => parseInt(part.slice(130), 16)).every((v) => v === 27 || v === 28)).toBe(true);
      });

      // Codex r2 on #1403: the phone signed the session already, so the
      // core answers safe.message_sign with the session's state itself; a
      // scripted core substitutes another session's or Safe's. Refused.
      test("a faulty core's answer to safe.message_sign itself, the phone signed already: refused, nothing relayed", async () => {
        const text = 'freedom phone owner, signed already';
        const { asked, decided, board, signing, session, request } = await asking(text, { viaSession: true });
        await panel.markSent(request.jobId);
        panel.respond(request.jobId, { result: phoneSignature(PHONE, request) });
        expect(await signing).toMatchObject({ collected: 2, complete: true });
        for (const edit of [
          (state) => ({ ...state, hash: '0x' + 'cd'.repeat(32) }),
          (state) => ({ ...state, safeIndex: safeA.index }),
        ]) {
          let genuine = null;
          scripts.set('safe.message_sign', (reply) => {
            genuine = reply;
            return edit(reply);
          });
          const seen = panel.requests().length;
          await expect(messages.sign(safeC.index, PHONE_INDEX, session.token)).rejects.toThrow(
            "The identity core answered no state for the phone's signature"
          );
          expect(genuine).toMatchObject({ safeIndex: safeC.index, kind: 'message', hash: safeMessageHash(text) });
          expect(panel.requests()).toHaveLength(seen);
        }
        scripts.clear();
        // The page's request ends with the board refused; the session goes.
        expect(await env.decide(board.handle, false, {})).toEqual({ ok: true });
        expect((await asked.answer).error).toMatchObject({ code: 4001 });
        await within(decided);
      });

      test("the QR closed while the phone waits: the board shows the owner unsigned again; its Reject refuses the page, the session goes, the late answer kept by no one, the Safe free", async () => {
        const { asked, decided, signing, request } = await asking('freedom phone owner, cancelled');
        await panel.markSent(request.jobId);
        // The user closes the QR in the phone panel: the owner's step ends,
        // and the board shows again with the phone owner unsigned.
        const shownBefore = env.prompts().length;
        const cancelsBefore = callsOf('safe.message_cancel').length;
        panel.respond(request.jobId, { error: { code: 'REMOTE_USER_CANCELLED' } });
        await until(() => env.prompts().length > shownBefore, 'the board shown again');
        const again = env.prompts()[shownBefore];
        expect(again).toMatchObject({ kind: 'eth.safe_message', view: { collected: 1 } });
        expect(again.view.owners.find((owner) => owner.index === PHONE_INDEX)).toMatchObject({ signed: false });
        expect(await within(signing)).toEqual({ ok: true });
        // Reject on the board: the page's request ends, and its session is cancelled.
        expect(await env.decide(again.handle, false, {})).toEqual({ ok: true });
        expect((await asked.answer).error).toMatchObject({ code: 4001 });
        await within(decided);
        // This case's own cancel, of its own session.
        expect(callsOf('safe.message_cancel').slice(cancelsBefore)).toHaveLength(1);
        expect(messages.getSession(safeC.index)).toBeFalsy();
        const late = phoneSignature(PHONE, request);
        panel.respond(request.jobId, { result: late });
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: false });
        await expect(vaultBackend.phone.result({ job: request.jobId, sender: panel.id, result: late })).rejects.toThrow();
        // Free: the next send proposes and the vault owner signs it.
        const next = await propose(safeC, '3000');
        expect(next).toMatchObject({ collected: 1, proposed: true });
        await transactions.cancelSafeSend(safeC.index, { safeTxHash: next.safeTxHash });
      });

      // Codex round 2 on #1563: the page's tab closed while the phone
      // waits ends that job (the QR closed) and cancels that session, and
      // the phone's late answer is kept by no one.
      test("the page's tab closed while the phone waits: that job aborted, that session cancelled, the late answer kept by no one, the Safe free", async () => {
        const own = env.tab(`${PHONE_SITE}/app`);
        const { asked, signing, session, request } = await asking('freedom phone owner, tab closed', { on: own });
        await panel.markSent(request.jobId);
        const cancelsBefore = callsOf('safe.message_cancel').length;
        own.guest.destroy();
        await until(() => panel.aborts().includes(request.jobId), "the phone's job aborted");
        await until(() => !messages.getSession(safeC.index), 'the session dropped');
        // This case's own cancel, of this session.
        const cancels = callsOf('safe.message_cancel').slice(cancelsBefore);
        expect(cancels).toHaveLength(1);
        expect(cancels[0].params).toEqual({ safe: safeC.index, session: session.session });
        await within(signing.catch(() => null));
        await within(asked.answer.then(() => null, () => null));
        const late = phoneSignature(PHONE, request);
        panel.respond(request.jobId, { result: late });
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: false });
        await expect(vaultBackend.phone.result({ job: request.jobId, sender: panel.id, result: late })).rejects.toThrow();
        // Free: the next send proposes and the vault owner signs it.
        const next = await propose(safeC, '3000');
        expect(next).toMatchObject({ collected: 1, proposed: true });
        await transactions.cancelSafeSend(safeC.index, { safeTxHash: next.safeTxHash });
      });

      // The page's document ended by a navigation while the phone waits: the
      // same, from the document's end (page-devices.js), which also covers
      // an error page that replaces it, where Electron emits no did-navigate.
      test("the page navigated away while the phone waits: that job aborted, that session cancelled, the Safe free", async () => {
        const own = env.tab(`${PHONE_SITE}/app`);
        const { asked, signing, session, request } = await asking('freedom phone owner, navigated', { on: own });
        await panel.markSent(request.jobId);
        const cancelsBefore = callsOf('safe.message_cancel').length;
        own.guest.commit(`${PHONE_SITE}/elsewhere`);
        await until(() => panel.aborts().includes(request.jobId), "the phone's job aborted");
        await until(() => !messages.getSession(safeC.index), 'the session dropped');
        const cancels = callsOf('safe.message_cancel').slice(cancelsBefore);
        expect(cancels.length).toBeGreaterThanOrEqual(1);
        expect(cancels[0].params).toEqual({ safe: safeC.index, session: session.session });
        await within(signing.catch(() => null));
        await within(asked.answer.then(() => null, () => null));
        const late = phoneSignature(PHONE, request);
        panel.respond(request.jobId, { result: late });
        expect(await panel.markSent(request.jobId)).toEqual({ allowed: false });
        const next = await propose(safeC, '3000');
        expect(next).toMatchObject({ collected: 1, proposed: true });
        await transactions.cancelSafeSend(safeC.index, { safeTxHash: next.safeTxHash });
      });
    });
  });

  describe("a page's requests, through the core's relay and prompts", () => {
    let env;
    let page;

    beforeAll(async () => {
      env = harness();
      page = await env.connected(`${SITE}/app`, safeA.index);
    });

    test("a page's message: personal_sign through the core's prompt; safe.message_start under the page; the vault owner's EIP-1271 signature over the SafeMessage", async () => {
      const text = 'freedom safe-3 gates';
      const hexMessage = '0x' + Buffer.from(text, 'utf8').toString('hex');
      const asked = env.asking(page, 'personal_sign', [hexMessage, safeA.address]);
      const shown = await asked.prompt();
      expect(shown).toMatchObject({ kind: 'eth.sign' });
      expect(await env.decide(shown.handle, true, {})).toEqual({ ok: true });
      const answer = await asked.answer;
      expect(answer.result).toMatch(/^0x[0-9a-f]{130}$/i);
      const safeMessageHash = TypedDataEncoder.hash(
        { chainId: 100, verifyingContract: getAddress(safeA.address) },
        { SafeMessage: [{ name: 'message', type: 'bytes' }] },
        { message: hashMessage(text) }
      );
      const signer = recoverAddress(safeMessageHash, answer.result);
      expect([world.accounts[0].address, world.accounts[1].address]).toContain(signer);
    });

    test("a site's send: the core reads the Safe before its prompt (Safe transaction #0); the { device } recorded and proposed under the page; executed past the site's guard, the hash to the page", async () => {
      const to = Wallet.createRandom().address;
      stub.setBalance(to, 0n);
      const value = parseEther('0.1');
      const before = stub.calls.length;
      const asked = env.asking(page, 'eth_sendTransaction', [
        { from: safeA.address, to, value: '0x' + value.toString(16) },
      ]);
      const shown = await asked.prompt();
      expect(shown).toMatchObject({ kind: 'eth.send' });
      expect(shown.view.safeTx).toEqual({ nonce: 0 });
      // The eight reads, from both endpoints, before the prompt.
      const reads = safeReads(stub.calls.slice(before), safeA.address);
      expect(reads.get(0)).toEqual(EIGHT);
      expect(reads.get(1)).toEqual(EIGHT);
      // The approve's answer comes once main's steps for it end. The vault
      // owner's signature meets this 1-of-2 Safe's threshold of one, so main
      // executes the proposed SafeTx at once, under the site, with no board
      // choice asked.
      const executionsBefore = stub.executions.length;
      const sentBefore = stub.sent.length;
      // The page's decision, recorded for the SafeTx until it has executed:
      // read as main drops it.
      let recordAtExecution;
      // The proposal's reply: the core's mark that it proposed the entry.
      const proposals = [];
      const propose = transactions.proposeSiteSafeSend;
      const proposing = jest.spyOn(transactions, 'proposeSiteSafeSend').mockImplementation(async (options) => {
        const state = await propose(options);
        proposals.push(state);
        return state;
      });
      const drop = records.drop;
      const dropping = jest.spyOn(records, 'drop').mockImplementation((safeIndex, safeTxHash) => {
        recordAtExecution ??= records.recordFor(safeIndex);
        return drop(safeIndex, safeTxHash);
      });
      try {
        expect(await env.decide(shown.handle, true, {})).toEqual({ ok: true });
      } finally {
        dropping.mockRestore();
        proposing.mockRestore();
      }
      expect(proposals).toHaveLength(1);
      expect(proposals[0]).toMatchObject({ collected: 1, threshold: 1, proposed: true });
      const answer = await asked.answer;
      expect(answer.result).toMatch(/^0x[0-9a-f]{64}$/);
      // No board was shown: only the page's own prompt.
      expect(env.prompts().filter((prompt) => prompt.kind === 'eth.safe_send')).toEqual([]);
      // One execution, of the SafeTx the page's decision was recorded for,
      // and one broadcast, whose hash the page got.
      expect(stub.executions.slice(executionsBefore)).toHaveLength(1);
      const executed = stub.executions.at(-1);
      expect(executed).toMatchObject({ safe: getAddress(safeA.address), ok: true });
      expect(recordAtExecution).toMatchObject({ hash: executed.safeTxHash });
      expect(proposals[0].safeTxHash).toBe(executed.safeTxHash);
      expect(records.recordFor(safeA.index)).toBeNull();
      expect(stub.sent.slice(sentBefore)).toHaveLength(1);
      expect(stub.sent.at(-1).hash).toBe(answer.result);
      expect(stub.balanceOf(to)).toBe(value);
      expect(await transactions.getSafeSendState(safeA.index)).toBeNull();
    });

    // As the app starts, the core's chain data waits for chain-config.js's
    // first chain.configure (once the endpoints' checks settle). A site's
    // send from a Safe written to the core before it would find no Gnosis
    // endpoint for the Safe's reads, and fail unverified with no prompt (r1
    // of #1399): it waits for the chain data (page-eip1193.js, core/chain.js
    // chainServingGeneration), then the core reads the Safe and prompts.
    test("as the core starts, a site's send waits for the core's chain data: then the core reads the Safe and its prompt shows the SafeTx", async () => {
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      await restartCore(world, { chainHeld: held });
      const written = recordWrites();
      const to = Wallet.createRandom().address;
      const before = stub.calls.length;
      let settled = null;
      const asked = env.asking(page, 'eth_sendTransaction', [{ from: safeA.address, to, value: '0x1' }]);
      asked.answer.then((answer) => {
        settled = answer;
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // Held: no answer (written early, the core would refuse it, finding
      // no Gnosis endpoint), nothing written to the core, no read.
      expect(settled).toBeNull();
      expect(written).not.toContain('eip1193.request');
      expect(safeReads(stub.calls.slice(before), safeA.address).size).toBe(0);
      release();
      const shown = await asked.prompt();
      expect(shown).toMatchObject({ kind: 'eth.send' });
      expect(shown.view.safeTx).toEqual({ nonce: 1 });
      const reads = safeReads(stub.calls.slice(before), safeA.address);
      expect(reads.get(0)).toEqual(EIGHT);
      expect(reads.get(1)).toEqual(EIGHT);
      expect(await env.decide(shown.handle, false, {})).toEqual({ ok: true });
      expect((await asked.answer).error).toMatchObject({ code: 4001 });
      expect(await transactions.getSafeSendState(safeA.index)).toBeNull();
    });

    // Codex r2 on #1399: the core restarting while a site's send waits for
    // its chain data. The send belongs to the process it waited on: it
    // fails, and the replacement, whose own chain data isn't configured yet
    // (its chain.configure held too), never gets it (core/chain.js
    // `servingGeneration`).
    test("the core restarting while a site's send waits for its chain data: the page gets -32603, and the replacement gets nothing", async () => {
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      await restartCore(world, { chainHeld: held });
      const written = recordWrites();
      const first = world.client.current;
      let settled = null;
      const asked = env.asking(page, 'eth_sendTransaction', [
        { from: safeA.address, to: Wallet.createRandom().address, value: '0x1' },
      ]);
      asked.answer.then((answer) => {
        settled = answer;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBeNull();
      // The process exits while the send waits; the client starts the next.
      first.child.kill('SIGKILL');
      await until(() => world.client.current !== first && world.client.state === 'ready', 'the replacement');
      expect((await asked.answer).error).toEqual({
        code: -32603,
        message: 'The identity core restarted before its chain data was configured',
      });
      expect(written).not.toContain('eip1193.request');
      // The replacement serves once its own chain data is configured.
      release();
      expect(await world.chainConfig.whenServing()).toBe(world.client.current);
      expect(written).not.toContain('eip1193.request');
      // The restart was this test's own: its one exit is expected.
      expect(world.exits).toHaveLength(1);
      world.exits.length = 0;
      world.pid = world.client.current.child.pid;
    });
  });
});

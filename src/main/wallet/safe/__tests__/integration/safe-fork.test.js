/**
 * A Safe on forked Gnosis through the real freedom-cored (freedom-core
 * design 0016; the SAFE-3 plan's point 11 and PR 10): the canonical Safe
 * 1.4.1 contracts on an anvil fork of live Gnosis check what the core and
 * main sign, with main's own modules on the core's Safe and Ledger backends
 * (test/helpers/safe-core-world.js, as safe-core.integration.test.js runs
 * them over a stub).
 *
 * The owners are the vault's own accounts (the core's vault, imported from
 * a test phrase) and a Ledger, the reference's device (ledger.json's
 * `typed-safe-tx`) behind main's relay and HID layer over a fake node-hid,
 * signing the live SafeTx. Accounts are funded with `anvil_setBalance`.
 * Chain 100 has two endpoints, anvil and a forwarder in front of it
 * (test-e2e/rpc-forwarder.js), named as two providers through the
 * test-only seam FREEDOM_E2E_PROVIDER_IDENTITIES as the Safe E2E names
 * them, so the core's quorum agrees and its Safe reads are verified.
 *
 * - The record's address, computed by the core, is the one the real
 *   factory deploys at, and the deployment claims funds sent to it before
 *   it existed (research doc Part B, decision 5).
 * - A 2-of-3 SafeTx signed by the Ledger (through the device) and a vault
 *   owner, executed by the real Safe with the core's executor-send token,
 *   moves those funds.
 * - A page's `personal_sign` answered with the vault owners' signatures,
 *   which the real Safe's fallback handler accepts (`isValidSignature`,
 *   EIP-1271).
 * - A phone owner (design 0016, "Phone owners"; the phone-owners plan's
 *   P2): a 2-of-3 of a vault owner, a phone and the Ledger. The core's job
 *   goes through main's binding and bridge to a fake phone panel (phonePanel,
 *   at the `phone:*` IPC; design 0012, PHN-3), where a scripted phone signs with a test
 *   key, its v 0/1 as some wallets send it. The real Safe executes the
 *   SafeTx with the phone's and the vault owner's signatures, and accepts a
 *   page's message both signed (EIP-1271).
 *
 * Needs `anvil` (foundry) on PATH, the public fork RPC, freedom-cored
 * (FREEDOM_CORED_PATH, or `npm run core:download`'s) and the Ledger vectors
 * (test/helpers/ledger-vectors.js); skips otherwise, unless
 * FREEDOM_SAFE_FORK_REQUIRED=1 (CI's Safe E2E job), which makes a missing
 * one a failure, e.g.
 *   FREEDOM_SAFE_FORK_REQUIRED=1 FREEDOM_CORE_LEDGER_VECTORS=…/freedom-core/vectors \
 *     npx jest src/main/wallet/safe/__tests__/integration/safe-fork
 */

const ANVIL_PORT = 18845;
const FORWARDER_PORT = 18846;
const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;
const FORWARDER_URL = `http://127.0.0.1:${FORWARDER_PORT}`;
// Before main's modules load (networks/e2e-provider-identities.js reads it
// once): anvil and its forwarder, two providers to the core's quorum.
process.env.FREEDOM_E2E_PROVIDER_IDENTITIES = JSON.stringify({
  [ANVIL_URL]: 'fork-anvil',
  [FORWARDER_URL]: 'fork-anvil-forwarder',
});

const mockWorld = {};
require('../../../../../../test/helpers/safe-core-world').mockSafeCoreModules(mockWorld);

const fs = require('fs');
const { spawnSync } = require('child_process');
const { Interface, Wallet, getAddress, hashMessage, parseEther } = require('ethers');
const {
  LEDGER_INDEX,
  PHONE_INDEX,
  createPageRelay,
  pageHarness,
  phonePanel,
  phoneSignature,
  relayedTypedData,
  startSafeCoreWorld,
  until,
} = require('../../../../../../test/helpers/safe-core-world');
const { FALLBACK_HANDLER, PROXY_FACTORY, SINGLETON } = require('../../../../../../test/helpers/safe-chain-stub');
const { ledgerVectors } = require('../../../../../../test/helpers/ledger-vectors');
const { deviceKey } = require('../../../../../../test/helpers/ledger-reference-device');
const { startRpcForwarder } = require('../../../../../../test-e2e/rpc-forwarder');
const { jsonRpc, startAnvilFork, teardown } = require('../../../../../../test-e2e/anvil-fork');

const FORK_URL = 'https://rpc.gnosischain.com';
// A phrase of this run's: the fork is live Gnosis, where the well-known
// test phrases' accounts have histories of their own.
const MNEMONIC = Wallet.createRandom().mnemonic.phrase;
const PASSWORD = 'Freedom-Safe-Fork-2026!';
const LEDGER_CASE = 'typed-safe-tx';
const SITE = `bzz://${'f0'.repeat(32)}`;
const PHONE_SITE = `bzz://${'f1'.repeat(32)}`;
// The phone owner's key, as the scripted phone holds it: a key of this run's.
const PHONE = Wallet.createRandom();
const MAGIC = '0x1626ba7e';
const SAFE_ABI = new Interface([
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function isValidSignature(bytes32 dataHash, bytes signature) view returns (bytes4)',
]);

function availability() {
  if (spawnSync('anvil', ['--version']).status !== 0) return 'anvil (foundry) is not on PATH';
  const probe = spawnSync('curl', [
    '-sf',
    '-m',
    '10',
    '-X',
    'POST',
    FORK_URL,
    '-H',
    'Content-Type: application/json',
    '-d',
    '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
  ]);
  if (probe.status !== 0) return `the fork RPC ${FORK_URL} is unreachable`;
  const binary = process.env.FREEDOM_CORED_PATH || require('../../../../core/cored-binary').getCoredBinaryPath();
  if (!binary || !fs.existsSync(binary)) return 'no freedom-cored: set FREEDOM_CORED_PATH or run npm run core:download';
  if (!ledgerVectors('ledger.json')) return 'no Ledger vectors: set FREEDOM_CORE_LEDGER_VECTORS';
  return null;
}

const missing = availability();
if (missing && process.env.FREEDOM_SAFE_FORK_REQUIRED === '1') {
  throw new Error(`The Safe fork test is required but ${missing}`);
}
if (missing) console.warn(`[safe-fork.test] skipping: ${missing}`);
const describeFork = missing ? describe.skip : describe;

jest.setTimeout(300_000);

// The suite's own reads, straight to anvil, each bounded: a cold one waits
// for anvil's fetch from the public RPC.
const READ_TIMEOUT_MS = 30_000;
const rpc = (method, params = []) => jsonRpc(ANVIL_URL, method, params, READ_TIMEOUT_MS);

const balanceOf = async (address) => BigInt(await rpc('eth_getBalance', [address, 'latest']));
const safeCall = async (address, name, args = []) =>
  SAFE_ABI.decodeFunctionResult(
    name,
    await rpc('eth_call', [{ to: address, data: SAFE_ABI.encodeFunctionData(name, args) }, 'latest'])
  );
const fund = (address, wei) => rpc('anvil_setBalance', [address, '0x' + BigInt(wei).toString(16)]);

// The warm-up's bound (warmFork): past it, the setup fails.
const WARM_UP_MS = 60_000;
// A call the warm-up's estimate executes on the proxy factory.
const PROXY_CREATION_CODE = new Interface(['function proxyCreationCode() pure returns (bytes)']).encodeFunctionData(
  'proxyCreationCode'
);

/**
 * Loads into the fork, before the first case, the state the core's first
 * Safe status would otherwise wait for anvil to fetch. A fresh fork holds
 * none: anvil fetches each account, its code and each storage slot from the
 * public RPC the first time something reads it, one round trip at a time,
 * while the core gives each read its quorum's timeout (quorum.timeoutMs,
 * 5 s, in safe-core-world's registry as in chains.json for Gnosis).
 *
 * - The Safe contracts' code, which the status's estimate executes.
 * - The pending block's system contracts. Before anvil runs an
 *   eth_estimateGas, it applies the pending block's system calls, and on a
 *   cold fork that reads the EIP-2935 and EIP-4788 contracts, the EIP-7002
 *   and EIP-7251 request contracts (each account, then 1, 2, 4 and 4 storage
 *   slots) and, as the call runs, the coinbase: 16 round trips, one after
 *   another, past the 5 s at ~300 ms each, and on CI the first status
 *   failed "Gas estimation failed: Chain request failed". An estimate made
 *   here, from the executor to the proxy factory as the status's is, pays
 *   them. What
 *   stays cold is what moves with the pending block (the EIP-4788 slots of
 *   its timestamp, the EIP-2935 slot of its number), 2 or 3 round trips an
 *   estimate, and the new Safe's own address.
 *
 * Bounded: a read still running after WARM_UP_MS fails the setup.
 */
async function warmFork(executor) {
  const started = Date.now();
  const read = (method, params) => jsonRpc(ANVIL_URL, method, params, WARM_UP_MS);
  await Promise.all([
    ...[SINGLETON, PROXY_FACTORY, FALLBACK_HANDLER].map((address) => read('eth_getCode', [address, 'latest'])),
    read('eth_estimateGas', [{ from: executor, to: PROXY_FACTORY, value: '0x0', data: PROXY_CREATION_CODE }]),
  ]);
  console.log(`[safe-fork.test] warmed the fork in ${Date.now() - started} ms`);
}

describeFork('a Safe on forked Gnosis through the real freedom-cored', () => {
  const world = mockWorld;
  let anvil;
  let forwarder;
  // The forwarder's exchanges, one line each (`method(first param) -> …`).
  const forwarded = [];
  let ledger;
  let safe;
  let service;
  let transactions;
  let vaultBackend;

  beforeAll(async () => {
    // Stopped on every path (anvil-fork.js): a start that fails stops it
    // itself, and afterAll stops it after a setup step that threw.
    anvil = await startAnvilFork({ forkUrl: FORK_URL, port: ANVIL_PORT, args: ['--silent'] });
    forwarder = await startRpcForwarder(ANVIL_URL, FORWARDER_PORT, { log: (line) => forwarded.push(line) });
    const c = ledgerVectors('ledger.json').cases.find((one) => one.id === LEDGER_CASE);
    ledger = { path: c.record.path, address: deviceKey(c.record.path).address };
    service = require('../../core-accounts');
    transactions = require('../../safe-transactions');
    ({ vaultBackend } = require('../../../../core/vault-backend'));
    createPageRelay(world);
    await startSafeCoreWorld(world, {
      binary: process.env.FREEDOM_CORED_PATH || require('../../../../core/cored-binary').getCoredBinaryPath(),
      urls: [ANVIL_URL, FORWARDER_URL],
      fetch,
      mnemonic: MNEMONIC,
      password: PASSWORD,
      ledger,
      vectors: ledgerVectors('ledger.json'),
      phone: PHONE.address,
    });
    // The executor (the vault's first account) pays for the activation and
    // the execution.
    await fund(world.accounts[0].address, parseEther('10'));
    await warmFork(world.accounts[0].address);
  });

  afterAll(async () => {
    // Each broadcast leaves tx-recorder's receipt poll running in the
    // background (pollReceipt); let the payments settle before the core and
    // anvil stop, so no poll outlives the test and fails the job after it.
    const history = require('../../../../payment-history');
    const until = Date.now() + 30000;
    const pendingNow = () => history.getCount({ status: 'pending' }).catch(() => 0);
    while (Date.now() < until && (await pendingNow())) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // Every step runs, each even if one before it failed; anvil's returns
    // once it has exited and its port is free.
    await teardown(
      () => world.stop?.(),
      () => forwarder?.close(),
      () => anvil?.stop()
    );
  }, 60000);

  afterEach(() => {
    expect(world.exits).toEqual([]);
    expect(world.errors).toEqual([]);
    expect(world.device.unrecorded).toEqual([]);
  });

  test("the core's record of a 2-of-3 Safe names an address with no code yet, which the core's status reads from both endpoints", async () => {
    safe = await service.createSafeAccount({ name: 'Fork Joint', ownerIndexes: [0, 1, LEDGER_INDEX], threshold: 2 });
    expect(safe).toMatchObject({ type: 'safe', owners: [0, 1, LEDGER_INDEX], threshold: 2 });
    expect(await rpc('eth_getCode', [safe.address, 'latest'])).toBe('0x');
    const before = forwarded.length;
    const status = await service.getSafeStatus(safe.index);
    // The second endpoint was asked too: the core's quorum of two.
    const codeRead = `eth_getcode("${safe.address.toLowerCase()}")`;
    expect(forwarded.slice(before).some((line) => line.toLowerCase().startsWith(codeRead))).toBe(true);
    expect(status).toMatchObject({ deployed: false, executorIndex: 0, needsFunds: false });
    expect(BigInt(status.executorBalance)).toBe(parseEther('10'));
  });

  test("the activation: the real factory deploys the record's Safe, with its owners and threshold, and it keeps funds sent to it before it existed", async () => {
    // Someone pays the Safe before it exists.
    await fund(safe.address, parseEther('1'));
    const result = await service.activateSafe(safe.index, {});
    expect(result).toMatchObject({ safeAddress: safe.address });
    expect((await rpc('eth_getCode', [safe.address, 'latest'])).length).toBeGreaterThan(2);
    const [owners] = await safeCall(safe.address, 'getOwners');
    expect([...owners].map((owner) => owner.toLowerCase()).sort()).toEqual(
      [world.accounts[0].address, world.accounts[1].address, ledger.address].map((owner) => owner.toLowerCase()).sort()
    );
    expect((await safeCall(safe.address, 'getThreshold'))[0]).toBe(2n);
    expect(await balanceOf(safe.address)).toBe(parseEther('1'));
    const receipt = await rpc('eth_getTransactionReceipt', [result.hash]);
    expect(receipt.status).toBe('0x1');
    expect(getAddress(receipt.to)).toBe(getAddress(PROXY_FACTORY));
    // Marked on the verified receipt; its setup then reads unchanged.
    expect(world.stored(safe.index).deployed).toEqual({ 100: { verified: true } });
    expect((await service.getSafeStatus(safe.index)).setup).toMatchObject({ state: 'unchanged' });
  });

  test('a 2-of-3 SafeTx signed by the Ledger, through its device, and a vault owner, executed by the real Safe with the core\'s token, moves the funds', async () => {
    const recipient = Wallet.createRandom().address;
    const value = parseEther('1').toString();
    // Locked: no vault owner signs as it is proposed, so the Ledger signs first.
    await vaultBackend.lock();
    const request = { tx: { to: recipient, value, data: '0x' }, chainId: 100 };
    const first = await transactions.confirmSafeSend({ sender: null, safeIndex: safe.index, request, approvals: null });
    expect(first).toMatchObject({ code: 'SAFE_TX_PREPARED', prepared: { nonce: 0 } });
    const { token } = await transactions.confirmSafeSend({
      sender: null,
      safeIndex: safe.index,
      request: { ...request, prepared: first.prepared.id },
      approvals: null,
    });
    const proposed = await transactions.proposeSafeSend({
      safeIndex: safe.index,
      tx: request.tx,
      chainId: 100,
      display: { asset: null, toAddress: recipient, amount: value },
      authorization: { confirmation: token },
    });
    expect(proposed).toMatchObject({ collected: 0, threshold: 2, proposed: true });
    const { safeTxHash } = proposed;

    world.device.play(LEDGER_CASE, { sign: () => safeTxHash });
    const signed = await transactions.signSafePending(safe.index, LEDGER_INDEX, { safeTxHash });
    expect(signed).toMatchObject({ collected: 1 });
    await until(() => world.relay.stats().parents === 0, 'the relay to let go of the Ledger');

    await vaultBackend.unlock(PASSWORD);
    expect(await transactions.signSafePending(safe.index, 0, { safeTxHash })).toMatchObject({ collected: 2 });

    const executed = await transactions.executeSafePending(safe.index, { safeTxHash });
    expect(executed).toMatchObject({ safeTxHash, status: 'executed', executed: { hash: expect.any(String) } });
    // The execution's own receipt, mined and successful, before the balances
    // are read (a failure says why instead of a bare balance mismatch).
    let receipt = null;
    for (let i = 0; i < 40 && !receipt; i += 1) {
      receipt = await rpc('eth_getTransactionReceipt', [executed.executed.hash]);
      if (!receipt) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(receipt).toMatchObject({ status: '0x1' });
    expect(await balanceOf(recipient)).toBe(parseEther('1'));
    expect(await balanceOf(safe.address)).toBe(0n);
    expect((await safeCall(safe.address, 'nonce'))[0]).toBe(1n);
    expect(await transactions.getSafeSendState(safe.index)).toBeNull();
  });

  // One page harness for the page's tests.
  let sharedHarness = null;
  const harness = () => (sharedHarness ??= pageHarness(world));

  test("a page's personal_sign: the vault owners' signatures over the SafeMessage pass the real Safe's isValidSignature (EIP-1271)", async () => {
    const env = harness();
    const page = await env.connected(`${SITE}/app`, safe.index);
    const text = 'freedom 1271 on the core';
    const asked = env.asking(page, 'personal_sign', ['0x' + Buffer.from(text, 'utf8').toString('hex'), safe.address]);
    const shown = await asked.prompt();
    expect(shown).toMatchObject({ kind: 'eth.sign' });
    // Unlocked: both vault owners sign as the core's session opens, which
    // meets the threshold, so no board is shown.
    expect(await env.decide(shown.handle, true, {})).toEqual({ ok: true });
    const { result: signature } = await asked.answer;
    expect(signature).toMatch(/^0x[0-9a-f]{260}$/i);
    const [verdict] = await safeCall(safe.address, 'isValidSignature', [hashMessage(text), signature]);
    expect(verdict).toBe(MAGIC);
    // The same signature over another message is refused by the contract.
    await expect(safeCall(safe.address, 'isValidSignature', [hashMessage('tampered'), signature])).rejects.toThrow();
  });

  describe('a phone owner: a vault owner, the phone and the Ledger, 2 of 3', () => {
    let panel;
    let phoneSafe;

    /** The phone's answer to the next request the chrome gets, from `ask()`; v 0/1. */
    async function phoneAnswers(ask) {
      const seen = panel.requests().length;
      const asked = ask();
      const request = await panel.request(seen);
      expect(request).toMatchObject({ method: 'eth_signTypedData_v4', address: PHONE.address, chain: { chainId: '0x64' } });
      expect(getAddress(request.params[0])).toBe(PHONE.address);
      expect(await panel.markSent(request.jobId)).toEqual({ allowed: true });
      panel.respond(request.jobId, { result: phoneSignature(PHONE, request, { v01: true }) });
      return { request, answer: await asked };
    }

    beforeAll(async () => {
      panel = phonePanel(world);
      if (!(await vaultBackend.status()).unlocked) await vaultBackend.unlock(PASSWORD);
      phoneSafe = await service.createSafeAccount({
        name: 'Fork Phone Joint',
        ownerIndexes: [0, PHONE_INDEX, LEDGER_INDEX],
        threshold: 2,
      });
      await service.activateSafe(phoneSafe.index, {});
      const [owners] = await safeCall(phoneSafe.address, 'getOwners');
      expect([...owners].map((owner) => owner.toLowerCase()).sort()).toEqual(
        [world.accounts[0].address, PHONE.address, ledger.address].map((owner) => owner.toLowerCase()).sort()
      );
      await fund(phoneSafe.address, parseEther('1'));
    });

    test("a SafeTx the vault owner signed as it was proposed and the phone signed through the core's job: the real Safe executes it", async () => {
      const recipient = Wallet.createRandom().address;
      const value = parseEther('0.4').toString();
      const request = { tx: { to: recipient, value, data: '0x' }, chainId: 100 };
      const first = await transactions.confirmSafeSend({ sender: null, safeIndex: phoneSafe.index, request, approvals: null });
      const { token } = await transactions.confirmSafeSend({
        sender: null,
        safeIndex: phoneSafe.index,
        request: { ...request, prepared: first.prepared.id },
        approvals: null,
      });
      // Unlocked: the vault owner signs as it is proposed.
      const proposed = await transactions.proposeSafeSend({
        safeIndex: phoneSafe.index,
        tx: request.tx,
        chainId: 100,
        display: { asset: null, toAddress: recipient, amount: value },
        authorization: { confirmation: token },
      });
      expect(proposed).toMatchObject({ collected: 1, threshold: 2, proposed: true });
      const { safeTxHash } = proposed;
      const { request: relayed, answer: signed } = await phoneAnswers(() =>
        transactions.signSafePending(phoneSafe.index, PHONE_INDEX, { safeTxHash })
      );
      const typed = relayedTypedData(relayed);
      expect(typed.primaryType).toBe('SafeTx');
      expect(signed).toMatchObject({ safeTxHash, collected: 2 });

      const executed = await transactions.executeSafePending(phoneSafe.index, { safeTxHash });
      expect(executed).toMatchObject({ safeTxHash, status: 'executed', executed: { hash: expect.any(String) } });
      let receipt = null;
      for (let i = 0; i < 40 && !receipt; i += 1) {
        receipt = await rpc('eth_getTransactionReceipt', [executed.executed.hash]);
        if (!receipt) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(receipt).toMatchObject({ status: '0x1' });
      expect(await balanceOf(recipient)).toBe(parseEther('0.4'));
      expect((await safeCall(phoneSafe.address, 'nonce'))[0]).toBe(1n);
      expect(await transactions.getSafeSendState(phoneSafe.index)).toBeNull();
    });

    test("a page's personal_sign signed by the vault owner and the phone: the real Safe's isValidSignature accepts it (EIP-1271)", async () => {
      const env = harness();
      const page = await env.connected(`${PHONE_SITE}/app`, phoneSafe.index);
      const text = 'freedom 1271, a phone owner on the core';
      const asked = env.asking(page, 'personal_sign', ['0x' + Buffer.from(text, 'utf8').toString('hex'), phoneSafe.address]);
      const shown = await asked.prompt();
      // The approve's answer comes once main's steps for it end.
      const decided = env.decide(shown.handle, true, {});
      // The vault owner signed as the session opened; the board waits for the phone.
      const board = await asked.prompt(2);
      expect(board).toMatchObject({ kind: 'eth.safe_message', view: { state: { collected: 1, threshold: 2 } } });
      const { answer: state } = await phoneAnswers(() =>
        require('../../core-messages').sign(phoneSafe.index, PHONE_INDEX, board.view.state.token)
      );
      expect(state).toMatchObject({ collected: 2, complete: true });
      expect(await env.decide(board.handle, true, {})).toEqual({ ok: true });
      expect(await decided).toEqual({ ok: true });
      const { result: signature } = await asked.answer;
      expect(signature).toMatch(/^0x[0-9a-f]{260}$/i);
      const [verdict] = await safeCall(phoneSafe.address, 'isValidSignature', [hashMessage(text), signature]);
      expect(verdict).toBe(MAGIC);
    });
  });
});

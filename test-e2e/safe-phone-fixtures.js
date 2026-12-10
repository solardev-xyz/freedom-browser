// Fixtures for the Safe + phone-owner E2E: the anvil Gnosis fork and
// pre-seeded vault from the Safe E2E, plus the openlv services from the
// remote-signing E2E (local MQTT relay + bridge-page server), so a
// phone owner can co-sign a SafeTx through the real stack.
//
// The vault carries THREE owner records: the mnemonic account, a phone
// (remote) account whose key the fake phone page holds, and a second
// phone account that is never reachable — so a 2-of-3 Safe genuinely
// needs the phone signature after the vault's free one.

const { test: base, expect, _electron: electron, chromium } = require('@playwright/test');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { freedomPath } = require('../test/helpers/freedom-path');
const { Wallet } = require('ethers');

const repoRoot = path.resolve(__dirname, '..');
const identity = require(path.join(repoRoot, 'test', 'legacy-identity'));
const { createBridgeServer } = require(path.join(repoRoot, 'scripts', 'serve-bridge.js'));
const { startLocalMqttBroker } = require(path.join(repoRoot, 'test', 'helpers', 'local-mqtt-broker.js'));
const { WEBRTC_LOCAL_SWITCH } = require('../test/helpers/webrtc');
const { closeApp } = require('./close-app');
const { chromeWindow } = require('./chrome-window');
const { startRpcForwarder } = require('./rpc-forwarder');
const { waitForPortFree, stopAnvil, waitForFirstBlock } = require('./anvil-fork');

const VAULT_PASSWORD = 'Freedom-E2E-Safe-Phone-2026!';
const GNOSIS_FORK_URL = 'https://rpc.gnosischain.com';
const ANVIL_PORT = 18848; // distinct from the other suites
// The fork's second endpoint, a forwarder (rpc-forwarder.js).
const FORWARDER_PORT = 18850;
const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;

// Anvil/Hardhat-default test key — well-known, never funded on mainnet.
// The fake phone page signs with it; the seeded remote record carries
// its address.
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const phoneWallet = new Wallet(PHONE_KEY);
// Second remote owner that is never reachable in the test.
const DEAD_PHONE_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

const BUILTIN_GNOSIS_SOURCES = ['gno-gnosischain', 'gno-publicnode', 'gno-drpc-public'];

/**
 * anvil present + fork RPC reachable. With FREEDOM_PHONE_E2E_REQUIRED=1
 * (CI's phone-pairing step) a missing prerequisite throws instead of
 * skipping, as safe-fixtures.js does under FREEDOM_SAFE_E2E_REQUIRED.
 */
function safePhoneE2eAvailable() {
  let missing = null;
  if (spawnSync('anvil', ['--version']).status !== 0) {
    missing = 'anvil (foundry) is not on PATH';
  } else {
    const probe = spawnSync('curl', [
      '-sf', '-m', '10', '-X', 'POST', GNOSIS_FORK_URL,
      '-H', 'Content-Type: application/json',
      '-d', '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
    ]);
    if (probe.status !== 0) missing = `the fork RPC ${GNOSIS_FORK_URL} is unreachable`;
  }
  if (missing && process.env.FREEDOM_PHONE_E2E_REQUIRED === '1') {
    throw new Error(`Phone E2E required but ${missing}`);
  }
  return !missing;
}

async function rpc(method, params = []) {
  const res = await fetch(ANVIL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const { result, error } = await res.json();
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

async function startAnvilFork() {
  // The previous test's anvil may still be exiting (anvil-fork.js): wait,
  // or its answers would pass for this one's.
  if (!(await waitForPortFree(ANVIL_PORT))) throw new Error(`port ${ANVIL_PORT} is still in use: anvil can't start`);
  const proc = spawn('anvil', [
    '--fork-url', GNOSIS_FORK_URL,
    '--port', String(ANVIL_PORT),
    '--block-time', '2',
    '--silent',
  ]);
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`anvil exited with ${proc.exitCode}`);
    try {
      const chainId = await rpc('eth_chainId');
      if (parseInt(chainId, 16) === 100) {
        return { proc, forkBlock: parseInt(await rpc('eth_blockNumber'), 16) };
      }
      throw new Error(`unexpected chain id ${chainId}`);
    } catch (err) {
      if (Date.now() > deadline) {
        throw new Error(`anvil fork not ready: ${err.message}`, { cause: err });
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  anvil: async ({}, use) => {
    const { proc, forkBlock } = await startAnvilFork();
    const forwarder = await startRpcForwarder(ANVIL_URL, FORWARDER_PORT);
    // The app starts once the fork has mined its first block, which holds
    // every read up while it is mined (anvil-fork.js).
    await waitForFirstBlock(rpc, forkBlock, 15_000);
    await use({ url: ANVIL_URL, forwarderUrl: forwarder.url, rpc });
    await forwarder.close();
    await stopAnvil(proc);
  },

  // Local openlv services: signaling relay + bridge page.
  // eslint-disable-next-line no-empty-pattern
  services: async ({}, use) => {
    const [mqtt, bridgeServer] = await Promise.all([
      startLocalMqttBroker(),
      new Promise((resolve) => {
        const server = createBridgeServer();
        server.listen(0, '127.0.0.1', () => resolve(server));
      }),
    ]);
    const bridgeOrigin = `http://127.0.0.1:${bridgeServer.address().port}`;
    await use({ mqttUrl: mqtt.url, bridgeOrigin });
    await Promise.all([mqtt.close(), new Promise((resolve) => bridgeServer.close(resolve))]);
  },

  electronApp: async ({ anvil, services }, use) => {
    const tmpRoot = fs.mkdtempSync('/tmp/f-sp-');
    const userDataDir = path.join(tmpRoot, 'userData');
    const identityDir = path.join(tmpRoot, 'identity');
    const radicleDir = path.join(tmpRoot, 'rad');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(identityDir, { recursive: true });
    fs.mkdirSync(radicleDir, { recursive: true });

    fs.writeFileSync(
      freedomPath(userDataDir, 'settings.json'),
      JSON.stringify({
        enableIdentityWallet: true,
        startAntAtLaunch: false,
        startIpfsAtLaunch: false,
        startRadicleAtLaunch: false,
        enableRadicleIntegration: false,
      }),
      'utf-8'
    );

    fs.writeFileSync(
      freedomPath(userDataDir, 'network-config.json'),
      JSON.stringify({
        // Two endpoints for the one fork: anvil itself and a forwarder on a
        // second loopback port (rpc-forwarder.js says why not two anvils),
        // named as two providers by FREEDOM_E2E_PROVIDER_IDENTITIES below.
        endpointSources: {
          'e2e-anvil-gnosis': { role: 'rpc', keyed: false, coverage: { 100: anvil.url } },
          'e2e-anvil-gnosis-forwarder': {
            role: 'rpc',
            keyed: false,
            coverage: { 100: anvil.forwarderUrl },
          },
        },
        removedSources: BUILTIN_GNOSIS_SOURCES,
        // Read Gnosis from the fork only. Myotis and Colibri verify against
        // the *live* chain: their answers are correct there and wrong here
        // (the fork-funded Safe reads a verified balance of 0), so a
        // verifying source can never serve a fork. This keeps the
        // "nothing escapes to the live chain" promise above; it is not
        // what kept these specs alive — the SIGSEGV they used to hit (#453,
        // a Colibri receipt lookup trapping in WASM) was fixed in the WASM
        // runtime, and since COL-6 Colibri runs in freedom-colibrid, outside
        // Electron's main process.
        //
        // The quorum is asked first, so the Safe flow runs on verified reads,
        // as it would with two providers that agree. Direct answers when the
        // two disagree, e.g. one read lands just after a new block.
        networks: { 100: { access: { readOrder: ['quorum', 'direct'] } } },
      }),
      'utf-8'
    );

    const mnemonic = await identity.createVault(identityDir, VAULT_PASSWORD);
    const keys = identity.deriveAllKeys(mnemonic);
    fs.writeFileSync(
      path.join(identityDir, 'vault-meta.json'),
      JSON.stringify({
        addresses: { userWallet: keys.userWallet.address },
        activeWalletIndex: 0,
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: keys.userWallet.address },
          // Both stand for phone accounts their phone has answered for
          // (Check on Phone, or a verified signature): only such a phone
          // account can own a Safe (#1078).
          { index: 1, name: 'E2E Phone', address: phoneWallet.address, type: 'remote', addressCheck: 'matched' },
          { index: 2, name: 'Dead Phone', address: DEAD_PHONE_ADDRESS, type: 'remote', addressCheck: 'matched' },
        ],
      }),
      'utf-8'
    );

    const app = await electron.launch({
      args: ['.', WEBRTC_LOCAL_SWITCH],
      cwd: repoRoot,
      env: {
        ...process.env,
        FREEDOM_TEST_MODE: '1',
        FREEDOM_TEST_USER_DATA: userDataDir,
        // Test-only seam (src/main/networks/e2e-provider-identities.js).
        // Every loopback endpoint is one provider, so anvil and the
        // forwarder in front of it would be one quorum member; this names
        // them as two, so the fork's answers make the verified quorum a
        // Safe's activation needs. Only an unpackaged app honors it, and the
        // label it yields is this fixture's say-so, not two providers.
        FREEDOM_E2E_PROVIDER_IDENTITIES: JSON.stringify({
          [anvil.url]: 'e2e-anvil',
          [anvil.forwarderUrl]: 'e2e-anvil-forwarder',
        }),
        FREEDOM_IDENTITY_DATA: identityDir,
        FREEDOM_RADICLE_DATA: radicleDir,
        FREEDOM_OPENLV_SIGNALING: services.mqttUrl,
        // Shown, not hidden: a hidden window starves clicks of frames and
        // sends them to the <webview> guest (#536, #479; see safe-fixtures.js).
        FREEDOM_TEST_HIDE_WINDOW: '0',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
        LANG: 'en_US.UTF-8',
      },
      timeout: 20_000,
    });

    await use(app);

    await closeApp(app);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  },

  window: async ({ electronApp }, use) => {
    const window = await chromeWindow(electronApp);
    await window.waitForLoadState('domcontentloaded');
    await use(window);
  },

  // The "phone": a plain Chromium context for the bridge page.
  // eslint-disable-next-line no-empty-pattern
  phoneBrowser: async ({}, use) => {
    const browser = await chromium.launch({ args: [WEBRTC_LOCAL_SWITCH] });
    await use(browser);
    await browser.close();
  },
});

module.exports = { test, expect, safePhoneE2eAvailable, VAULT_PASSWORD, PHONE_KEY, phoneWallet };

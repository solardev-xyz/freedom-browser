/**
 * Main's copy of the built-in chains and tokens from the real freedom-cored
 * (freedom-core #784): read at the core's start, taken by the registries,
 * and equal to the fixture the unit tests use (test/helpers/core-builtins.js).
 * Runs on FREEDOM_CORED_PATH's build, or on the pinned binary with
 * FREEDOM_CORED_STORES_TEST=1, which CI's e2e-desktop job sets (there it
 * must be found); skipped otherwise, e.g.
 *   FREEDOM_CORED_PATH=…/freedom-core/target/debug/freedom-cored npx jest src/main/networks
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CoreClient } = require('../core/core-client');
const { CORE_BUILTINS } = require('../../../test/helpers/core-builtins');

const required = process.env.FREEDOM_CORED_STORES_TEST === '1';
const binary =
  process.env.FREEDOM_CORED_PATH || (required ? require('../core/cored-binary').getCoredBinaryPath() : null);
if (required && !(binary && fs.existsSync(binary))) {
  throw new Error('FREEDOM_CORED_STORES_TEST=1 needs freedom-cored: run npm run core:download');
}
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {} };

describeIfBinary('the built-in chains and tokens from the real core', () => {
  let root;
  let client;

  beforeEach(() => {
    jest.resetModules();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-core-builtins-'));
  });

  afterEach(async () => {
    if (client) await client.stop();
    client = null;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("the core's answer is the fixture, and the registries take it", async () => {
    const dataDir = path.join(root, 'identity');
    client = new CoreClient({
      spawn,
      command: binary,
      args: ['serve', '--data-dir', dataDir, '--lock-dir', path.join(root, 'locks'), '--parent-pid', String(process.pid)],
      log: quietLog,
      shellVersion: 'jest',
      grantRoot: root,
    });
    const builtins = require('./core-builtins');
    builtins.attachCore(client);
    await client.start();
    expect(client.hello.capabilities).toContain('builtins.list');

    const answer = await client.request('builtins.list', {}, { caller: 'shell' });
    expect(answer).toEqual(CORE_BUILTINS);

    await builtins.ready();
    expect(Object.keys(builtins.chains())).toEqual(['1', '100', '8453']);
    const tokens = require('../token-registry');
    expect(tokens.getToken('100:0xddafbb505ad214d7b80b1f830fccc89b60fb7a83')).toMatchObject({
      symbol: 'USDC',
      decimals: 6,
      builtin: true,
      logo: 'usdc-eth.png',
    });
    const registry = require('./network-registry');
    expect(registry.getNetwork(8453)).toMatchObject({ name: 'Base', logo: 'base.png', builtin: true });
  });
});

const { EventEmitter } = require('events');
const { runChild } = require('./myotis-child');

function setup(abi = 62, { omit = [] } = {}) {
  const host = new EventEmitter();
  host.connected = true;
  host.send = jest.fn();
  host.exit = jest.fn();
  const addon = {
    init: jest.fn(() => abi), create: jest.fn(() => 7), start: jest.fn(() => true), stop: jest.fn(),
    statusJson: jest.fn(() => JSON.stringify({ snapPeers: 2, snapServingPeers: 1 })), drainLogs: jest.fn(),
    ensRecordJson: jest.fn(), requestAccountJson: jest.fn(), estimateGasTxJson: jest.fn(),
    ethCallTxJson: jest.fn(), getCodeJson: jest.fn(), getStorageAtJson: jest.fn(),
    acceptStaleAnchor: jest.fn(() => true),
    createWithCheckpoint: jest.fn(() => 8),
    setBootEnodes: jest.fn(() => true),
    feeEstimateJson: jest.fn(), sendRawTransactionJson: jest.fn(),
    ethCallJson: jest.fn(async () => '{"resultHex":"0x1234"}'),
  };
  for (const method of omit) delete addon[method];
  const load = jest.fn(() => addon);
  runChild(host, load);
  const generation = 'current';
  const send = (message) => host.emit('message', { generation, ...message });
  const start = () => send({ type: 'start', addonPath: '/addon.node', network: 'mainnet', dataDir: '/profile/mainnet' });
  return { host, addon, load, send, start };
}

test.each([26, 31, 32, 33, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, '62'])('loads and starts native code only after explicit owned start; refuses ABI %s', (abi) => {
  const ctx = setup(abi);
  expect(ctx.load).not.toHaveBeenCalled();
  ctx.start();
  expect(ctx.addon.create).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'started', ok: false }));
  expect(ctx.host.exit).toHaveBeenCalled();
});

// ABI 34/35/36 entry points the wallet path depends on. A build without one
// must fail the handshake as `methods`, never start and serve a partial surface.
test.each(['ethCallTxJson', 'estimateGasTxJson', 'getCodeJson', 'getStorageAtJson'])(
  'refuses an addon without %s before init', (method) => {
    const ctx = setup(62, { omit: [method] });
    ctx.start();
    expect(ctx.addon.init).not.toHaveBeenCalled();
    expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'started', ok: false, failure: 'methods' }));
  });

test('forwards transaction-object calls to the ABI 35 entry point and passes refusals through', async () => {
  const ctx = setup(); ctx.start();
  ctx.addon.ethCallTxJson.mockResolvedValue('{"error":"invalid transaction object: x","code":-32602}');
  const tx = JSON.stringify({ to: '0x' + '11'.repeat(20), gas: '0x5208' });
  ctx.send({ type: 'request', id: 1, op: 'callTx', args: [tx, 'latest', ''] });
  await new Promise((resolve) => setImmediate(resolve));
  expect(ctx.addon.ethCallTxJson).toHaveBeenCalledWith(7, tx, 'latest', '');
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({
    id: 1, op: 'callTx', ok: true, result: { error: 'invalid transaction object: x', code: -32602 },
  }));
});

test('runs status and bounded native work in child, refusing surplus native operations', async () => {
  const ctx = setup(); ctx.start();
  const resolvers = [];
  ctx.addon.ethCallJson.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
  for (let id = 1; id <= 3; id++) ctx.send({ type: 'request', id, op: 'call', args: [] });
  expect(ctx.addon.ethCallJson).toHaveBeenCalledTimes(1);
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ id: 3, ok: false }));
  ctx.send({ type: 'request', id: 4, op: 'status', args: [] });
  expect(ctx.addon.statusJson).toHaveBeenCalledWith(7);
  expect(ctx.addon.drainLogs).toHaveBeenCalledWith(200);
  resolvers.forEach((resolve) => resolve('{"resultHex":"0x12"}'));
  await Promise.resolve();
});

test('rejects stale generations and stops admission before synchronous native stop', async () => {
  const ctx = setup(); ctx.start();
  ctx.send({ generation: 'old', type: 'request', id: 1, op: 'call', args: [] });
  expect(ctx.addon.ethCallJson).not.toHaveBeenCalled();
  ctx.addon.stop.mockImplementation(() => ctx.send({ type: 'request', id: 2, op: 'call', args: [] }));
  ctx.send({ type: 'stop' });
  expect(ctx.addon.ethCallJson).not.toHaveBeenCalled();
  expect(ctx.addon.stop).toHaveBeenCalledWith(7);
  expect(ctx.host.exit).toHaveBeenCalledWith(0);
});


test.each(['load', 'abi', 'create', 'start'])('reports only the bounded %s startup failure class', (failure) => {
  const ctx = setup();
  const operation = { load: ctx.load, abi: ctx.addon.init, create: ctx.addon.create, start: ctx.addon.start }[failure];
  operation.mockImplementation(() => { throw new Error('secret request payload'); });
  ctx.start();
  expect(ctx.host.send).toHaveBeenCalledWith({ generation: 'current', type: 'started', ok: false, failure });
  expect(JSON.stringify(ctx.host.send.mock.calls)).not.toContain('secret');
});


test('does not expose the stale-anchor risk bypass', async () => {
  const ctx = setup(); ctx.start();
  ctx.addon.statusJson.mockReturnValue('{"beaconState":"STALE_ANCHOR"}');
  ctx.send({ type: 'request', id: 1, op: 'accept-stale-anchor', args: [] });
  expect(ctx.addon.acceptStaleAnchor).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ id: 1, ok: false }));
});

test.each([false, true])('pushes pins after native start (checkpoint import: %s)', imported => {
  const ctx = setup();
  const pins = [`enode://${'ab'.repeat(64)}@1.2.3.4:30303`];
  ctx.send({ type: 'start', addonPath: '/addon.node', network: 'mainnet', dataDir: '/profile/mainnet',
    bootEnodes: [...pins, 'invalid', ...pins],
    ...(imported ? { checkpoint: { chainId: 1, network: 'mainnet', root: '0x' + 'ab'.repeat(32), slot: 1 } } : {}),
  });
  expect(ctx.addon.setBootEnodes).toHaveBeenCalledWith(imported ? 8 : 7, JSON.stringify(pins));
  expect(ctx.addon.start.mock.invocationCallOrder[0]).toBeLessThan(ctx.addon.setBootEnodes.mock.invocationCallOrder[0]);
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: true, seedPinsCount: 1, seedPinsApplied: true }));
});

test.each(['refused', 'throw', 'missing'])('optional seed %s does not fail native startup or leak diagnostics', variant => {
  const ctx = setup();
  if (variant === 'refused') ctx.addon.setBootEnodes.mockReturnValue(false);
  if (variant === 'throw') ctx.addon.setBootEnodes.mockImplementation(() => { throw new Error('private upstream detail'); });
  if (variant === 'missing') delete ctx.addon.setBootEnodes;
  ctx.send({ type: 'start', network: 'mainnet', bootEnodes: [`enode://${'ab'.repeat(64)}@1.2.3.4:30303`] });
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: true, seedPinsCount: 1, seedPinsApplied: false }));
  expect(ctx.host.exit).not.toHaveBeenCalled();
  expect(JSON.stringify(ctx.host.send.mock.calls)).not.toContain('private');
});

test('empty pins skip the addon call', () => {
  const ctx = setup(); ctx.start();
  expect(ctx.addon.setBootEnodes).not.toHaveBeenCalled();
});

test('imports only a chain-bound checkpoint through the explicit native capability', () => {
  const ctx = setup();
  const checkpoint = { chainId: 100, network: 'gnosis', root: '0x' + 'ab'.repeat(32), slot: 30000000 };
  ctx.send({ type: 'start', addonPath: '/addon.node', network: 'gnosis', dataDir: '/owned', checkpoint });
  expect(ctx.addon.create).not.toHaveBeenCalled();
  expect(ctx.addon.createWithCheckpoint).toHaveBeenCalledWith('gnosis', '/owned', checkpoint.root, checkpoint.slot);
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: true, checkpointSupported: true }));
});

test.each([
  { chainId: 1 }, { network: 'mainnet' }, { root: '0x' + '00'.repeat(32) }, { slot: 1.5 }, { slot: Number.MAX_SAFE_INTEGER + 1 },
])('refuses malformed or wrong-chain checkpoint before native creation: %s', (change) => {
  const ctx = setup();
  const checkpoint = { chainId: 100, network: 'gnosis', root: '0x' + 'ab'.repeat(32), slot: 30000000, ...change };
  ctx.send({ type: 'start', addonPath: '/addon.node', network: 'gnosis', dataDir: '/owned', checkpoint });
  expect(ctx.addon.create).not.toHaveBeenCalled();
  expect(ctx.addon.createWithCheckpoint).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: false, failure: 'configuration' }));
});

test('refuses an unsupported addon instead of falling back to its embedded checkpoint', () => {
  const ctx = setup(); delete ctx.addon.createWithCheckpoint;
  ctx.send({ type: 'start', addonPath: '/addon.node', network: 'mainnet', dataDir: '/owned',
    checkpoint: { chainId: 1, network: 'mainnet', root: '0x' + 'ab'.repeat(32), slot: 15000000 } });
  expect(ctx.addon.create).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: false, failure: 'checkpoint-unsupported' }));
});


test.each([undefined, null, NaN, '7', 7.5, {}])('refuses a non-integer native handle instead of starting it: %s', (handle) => {
  const ctx = setup();
  ctx.addon.create.mockReturnValue(handle);
  ctx.start();
  expect(ctx.addon.start).not.toHaveBeenCalled();
  expect(ctx.addon.stop).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith({ generation: 'current', type: 'started', ok: false, failure: 'create' });
});

test.each([false, true])('reports native ANCHOR_MISMATCH without starting or falling back (checkpoint=%s)', (withCheckpoint) => {
  const ctx = setup();
  ctx.addon.create.mockReturnValue(-3);
  ctx.addon.createWithCheckpoint.mockReturnValue(-3);
  const checkpoint = withCheckpoint ? { chainId: 1, network: 'mainnet', root: '0x' + 'ab'.repeat(32), slot: 15000000 } : null;
  ctx.send({ type: 'start', addonPath: '/addon.node', network: 'mainnet', dataDir: '/owned', checkpoint });
  expect(ctx.addon.start).not.toHaveBeenCalled();
  expect(ctx.host.send).toHaveBeenCalledWith(expect.objectContaining({ ok: false, failure: 'anchor-mismatch' }));
  if (withCheckpoint) expect(ctx.addon.create).not.toHaveBeenCalled();
});

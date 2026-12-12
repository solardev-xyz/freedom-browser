const os = require('os');
const { CoreClient, ShellError } = require('./core-client');
const { registerNamingShell } = require('./naming-shell');
const { registerNamingVerified } = require('./naming-verified');
const {
  attachChain,
  detachChain,
  chainDriver,
  chainSettingsChanged,
  checkEndpointChain,
  chainServingGeneration,
  servingGeneration,
} = require('./chain');
const { NOT_SENT } = require('./chain-shell');
const { ChainConfig } = require('./chain-config');
const { ChainDriver } = require('./chain-driver');

jest.mock('../ens-prefetch', () => ({ prefetchGatewayUrl: jest.fn() }));
jest.mock('../ipfs/gateway-transport', () => ({
  netGatewayFetch: jest.fn(),
  isOnionHostname: () => false,
}));
// Readiness and its transitions only: an unconfigured main runs no
// operation.
jest.mock('../myotis/myotis-manager', () => ({
  NETWORKS: new Map([[1, { chainId: 1, displayName: 'Ethereum' }]]),
  isReady: jest.fn(() => false),
  onAvailabilityTransition: jest.fn(),
}));
const myotis = require('../myotis/myotis-manager');

afterEach(() => detachChain());

/** A client with naming's executors, then chain data's, attached. */
function attached() {
  const client = new CoreClient({
    spawn: jest.fn(),
    command: 'freedom-cored',
    args: [],
    grantRoot: os.tmpdir(),
  });
  const config = {
    endpointUrl: () => 'https://a.rpc.example',
    generations: { ens: 1, tezos: 1, lifecycle: 1 },
  };
  registerNamingShell(client, config);
  const { running } = registerNamingVerified(client, config, { adapters: {} });
  const attachment = attachChain(client, { running });
  const call = (method, params) =>
    Promise.resolve().then(() =>
      client.handlerFor(method, params)(params, {
        signal: new AbortController().signal,
        charge: () => true,
      })
    );
  return { client, call, attachment };
}

test("chain data's executors take the chain thread's requests, and leave naming's", async () => {
  const { call } = attached();
  // Naming's, by their `generations`: refused as stale by naming's own.
  const naming = call('shell.rpc', { endpoint: 'e1', body: '{}', generations: { ens: 0 } });
  await expect(naming).rejects.toBeInstanceOf(ShellError);
  await expect(naming).rejects.toMatchObject({ code: 'stale_generation' });
  await expect(
    call('shell.verified', { myotis: 'call', generations: { lifecycle: 0 } })
  ).rejects.toMatchObject({ code: 'stale_generation' });
  // The chain thread's, by their `generation`.
  expect(
    await call('shell.rpc', {
      endpoint: 'e1',
      body: '{}',
      policy: 'plain',
      max_bytes: 1024,
      generation: 1,
      deadline_ms: 1000,
    })
  ).toEqual(NOT_SENT);
});

test('until a chain is configured, main performs nothing for the chain thread: not_sent', async () => {
  const { call } = attached();
  const generation = Number.MAX_SAFE_INTEGER;
  expect(
    await call('shell.rpc', {
      endpoint: 'e1',
      body: '{}',
      policy: 'plain',
      max_bytes: 1024,
      generation,
      deadline_ms: 1000,
    })
  ).toEqual(NOT_SENT);
  for (const op of [
    { myotis: 'broadcast', raw: '0x00' },
    { myotis: 'fee' },
    { colibri: 'request', method: 'eth_call', params: [], deadline_ms: 1000 },
  ]) {
    expect(await call('shell.verified', { ...op, chain_id: 1, generation })).toEqual(NOT_SENT);
  }
});

test('attached, the drivers serve calls; detached, there are none', () => {
  const { config, driver } = attached().attachment;
  expect(config).toBeInstanceOf(ChainConfig);
  expect(driver).toBeInstanceOf(ChainDriver);
  expect(chainDriver()).toBe(driver);
  detachChain();
  expect(chainDriver()).toBeNull();
  // Nothing to configure any more.
  expect(() => chainSettingsChanged()).not.toThrow();
});

test('a registry change and a Myotis transition reach the configuration', () => {
  const { config } = attached().attachment;
  const configure = jest.spyOn(config, 'configure').mockResolvedValue();
  const availability = jest.spyOn(config, 'availability').mockResolvedValue();
  chainSettingsChanged();
  expect(configure).toHaveBeenCalledTimes(1);
  const [onTransition] = myotis.onAvailabilityTransition.mock.calls.at(-1);
  onTransition({ chainId: 100, ready: true });
  expect(availability).toHaveBeenCalledTimes(1);
});

// Design 0005, "Endpoints serve their chain" (#93): a source being saved is
// asked its chain through the running configuration's checks, which keep
// the answer for the snapshot; with no core, through main's transport alone.
test("a source being saved is asked its chain through the configuration's checks", async () => {
  const { attachment } = attached();
  expect(attachment.config.checks).toBeTruthy();
  attachment.config.checks.ask = jest.fn(async () => 100);
  await expect(checkEndpointChain(100, 'https://mine.example')).resolves.toBe(100);
  expect(attachment.config.checks.ask).toHaveBeenCalledWith('https://mine.example');

  detachChain();
  const { netGatewayFetch } = require('../ipfs/gateway-transport');
  netGatewayFetch.mockRejectedValueOnce(new Error('offline'));
  await expect(checkEndpointChain(100, 'https://mine.example')).resolves.toBeNull();
  expect(netGatewayFetch).toHaveBeenCalled();
});

// #791 review, finding 2: the core stopped for good takes its endpoint
// checks with it.
test('detached, the configuration stops its endpoint checks', async () => {
  const { attachment } = attached();
  const dispose = jest.spyOn(attachment.config, 'dispose');
  const reset = jest.spyOn(attachment.config.checks, 'reset');
  detachChain();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(reset).toHaveBeenCalled();
});

// The barrier of a request whose reads the core makes itself (a Safe's,
// wallet/safe/): the process whose chain data is configured, which the
// request goes to alone (Codex r2 on #1399).
describe('servingGeneration', () => {
  const A = { number: 1 };
  const B = { number: 2 };
  // A chain configuration on a client whose current process is `serving`.
  function stub({ core = { gen: A }, served = A, serving = A } = {}) {
    const client = {
      whenReady: jest.fn(async () => {}),
      serves: (gen) => gen === serving,
      unavailable: (message) => Object.assign(new Error(message), { code: 'core_unavailable' }),
    };
    const chainConfig = { client, core, whenServing: jest.fn(async () => served) };
    return { client, chainConfig };
  }

  test('no chain configuration (the core runs no chain data): none, the request goes as any other', async () => {
    expect(await servingGeneration(null)).toBeNull();
    expect(await chainServingGeneration()).toBeNull();
  });

  test('the process whose chain data is configured', async () => {
    const { chainConfig, client } = stub();
    expect(await servingGeneration(chainConfig)).toBe(A);
    expect(client.whenReady).not.toHaveBeenCalled();
  });

  test('before the first handshake: the process it starts', async () => {
    const { chainConfig, client } = stub({ core: null });
    client.whenReady.mockImplementation(async () => {
      chainConfig.core = { gen: A };
    });
    expect(await servingGeneration(chainConfig)).toBe(A);
    expect(client.whenReady).toHaveBeenCalledTimes(1);
  });

  test('the process gone while the request waits (a restart): core_unavailable, never its replacement', async () => {
    const { chainConfig } = stub({ served: null, serving: B });
    await expect(servingGeneration(chainConfig)).rejects.toMatchObject({
      code: 'core_unavailable',
      message: 'The identity core restarted before its chain data was configured',
    });
    // Gone before the first handshake ends, too.
    const early = stub({ core: null, served: null, serving: null });
    await expect(servingGeneration(early.chainConfig)).rejects.toMatchObject({ code: 'core_unavailable' });
  });

  test('a process still running whose configuration failed gets the request, and answers it', async () => {
    const { chainConfig } = stub({ served: null, serving: A });
    expect(await servingGeneration(chainConfig)).toBe(A);
  });
});

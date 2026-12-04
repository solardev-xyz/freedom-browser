/**
 * The freedom-ipfsd client's configuration (freedom-core design 0007,
 * "Spawn" and "Methods"): where the binary is, the persistent process's
 * arguments, the handshake and what it accepts, and the shared client's
 * settings for the service. The supervision itself is ServiceClient's,
 * and the node's use of it is freedom-ipfsd-node.test.js's.
 */

const path = require('path');

jest.mock('electron', () => ({ app: { isPackaged: false } }), { virtual: true });

const { app } = require('electron');
const { fakeIpfsd, helloFor } = require('../../../test/helpers/fake-ipfsd');
const {
  IpfsdClient,
  ephemeralArgs,
  expectedServiceVersion,
  getIpfsdBinaryPath,
  ipfsdService,
  persistentArgs,
  validHello,
  HANG_GRACE_MS,
  SHUTDOWN_GRACE_MS,
  START_DEADLINE_MS,
  STOP_DEADLINE_MS,
  STATS_WATCHDOG_MS,
  confinementLog,
  validConfinement,
} = require('./ipfsd-client');

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const originalPath = process.env.FREEDOM_IPFSD_PATH;

afterEach(() => {
  app.isPackaged = false;
  Object.defineProperty(process, 'platform', originalPlatform);
  Object.defineProperty(process, 'arch', originalArch);
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
  else delete process.resourcesPath;
  if (originalPath === undefined) delete process.env.FREEDOM_IPFSD_PATH;
  else process.env.FREEDOM_IPFSD_PATH = originalPath;
});

const DIRECT = { mode: 'direct' };
const SOCKS5 = { mode: 'socks5', ip: '127.0.0.1', port: 9150 };
// What freedom-core design 0010 has the service report.
const CONFINEMENT = {
  mechanism: 'landlock-4+seccomp',
  files: 'enforced',
  exec: 'enforced',
  ipc: 'partial',
  network: 'none',
  gaps: ['signals'],
  reasons: {},
  resolution: 'system',
};
const { PINNED_IPFSD_VERSION } = require('./ipfsd-pin');

const HELLO = {
  protocol: 1,
  service_version: PINNED_IPFSD_VERSION,
  freedom_ipfs: { version: '0.4.6', git_commit: '0bb3e995a9f3da7d2df30939115cfee9b21bd212' },
  kind: 'persistent',
  network: DIRECT,
  confinement: CONFINEMENT,
};

/**
 * freedom-ipfsd 0.6.0's Windows report at step 2, under the restricted token
 * (freedom-core design 0010, D4, and its 2026-12-03 amendment, T11), each
 * `confinement` exactly as freedom-core's tests/confinement.rs printed it on
 * windows-latest for the release (#593 at c992cd1b: run 47315121064, job
 * 144980060232): the persistent process in direct mode, whose walk put G's
 * entry on its new data directory, and the ephemeral one in socks5 mode,
 * which is granted no file.
 */
const STEP2_REPORTS = {
  'persistent, direct':
    '{"exec":"partial","files":"partial","gaps":["acl_grants","attributes","parent_process"],"ipc":"unavailable","mechanism":"restricted-token+job","memory_cap":2147483648,"mitigations":{"dynamic_code":"set","extension_points":"set","image_load":"set"},"network":"none","reasons":{"ipc":"the restricted token limits local IPC only through each object\'s ACL: system pipes and RPC that grant Users or Everyone stay reachable, so nothing is claimed (design 0010, D4)"},"walk":{"changed":1,"finished":true,"linked_outside":0,"refused":0,"reparse_points":0,"skipped":0,"without_acls":0}}',
  'ephemeral, socks5':
    '{"exec":"partial","files":"partial","gaps":["acl_grants","attributes","parent_process"],"ipc":"unavailable","mechanism":"restricted-token+job","memory_cap":2147483648,"mitigations":{"dynamic_code":"set","extension_points":"set","image_load":"set"},"network":"unavailable","reasons":{"ipc":"the restricted token limits local IPC only through each object\'s ACL: system pipes and RPC that grant Users or Everyone stay reachable, so nothing is claimed (design 0010, D4)","network":"no per-process network rule on Windows without AppContainer; the service\'s gate enforces the policy"},"walk":{"changed":0,"finished":true,"linked_outside":0,"refused":0,"reparse_points":0,"skipped":0,"without_acls":0}}',
};
const LATER_STEP = 'needs a restricted token or AppContainer, a later step (design 0010, D4)';
const NO_NETWORK_RULE =
  "no per-process network rule on Windows without AppContainer; the service's gate enforces the policy";
/**
 * A broker that serves itself on step 1 (T12), as fc-service's
 * `job::fallen_back` makes it at ipfsd-v0.6.0, for the persistent process in
 * direct mode: an older Windows that lacks a process attribute leaves
 * `files` `unavailable`, with the call and its code, and the rest as step
 * 1's, with no walk.
 */
const STEP1_FALLBACK = Object.freeze({
  mechanism: 'job',
  files: 'unavailable',
  exec: 'partial',
  ipc: 'unavailable',
  network: 'none',
  gaps: ['parent_process'],
  reasons: {
    files:
      "this Windows lacks a process attribute the restricted token's relaunch needs (UpdateProcThreadAttribute: Win32 error 50); served on step 1",
    ipc: LATER_STEP,
  },
  mitigations: { dynamic_code: 'set', extension_points: 'set', image_load: 'set' },
  memory_cap: 2147483648,
});
/** Windows paths as main passes them: absolute (0.6.0 refuses others). */
const WIN_DATA_DIR = 'C:\\Users\\u\\AppData\\Roaming\\Freedom\\ipfs-data\\freedom-ipfs';
const WIN_LOCK_DIR = 'C:\\Users\\u\\AppData\\Roaming\\Freedom\\locks';

test.each([
  ['darwin', 'x64', 'mac', 'freedom-ipfsd'],
  ['darwin', 'arm64', 'mac', 'freedom-ipfsd'],
  ['linux', 'x64', 'linux', 'freedom-ipfsd'],
  ['linux', 'arm64', 'linux', 'freedom-ipfsd'],
  ['win32', 'x64', 'win', 'freedom-ipfsd.exe'],
  ['win32', 'arm64', 'win', 'freedom-ipfsd.exe'],
])('resolves dev and packaged paths for %s-%s', (platform, arch, os, binary) => {
  Object.defineProperty(process, 'platform', { value: platform });
  Object.defineProperty(process, 'arch', { value: arch });
  Object.defineProperty(process, 'resourcesPath', {
    value: path.join('packaged', 'resources'),
    configurable: true,
  });
  delete process.env.FREEDOM_IPFSD_PATH;
  expect(getIpfsdBinaryPath()).toBe(
    path.join(__dirname, '../../..', 'freedom-ipfsd-bin', `${os}-${arch}`, binary)
  );
  // The override is honoured only while the app isn't packaged.
  process.env.FREEDOM_IPFSD_PATH = path.join('custom', binary);
  expect(getIpfsdBinaryPath()).toBe(process.env.FREEDOM_IPFSD_PATH);
  app.isPackaged = true;
  expect(getIpfsdBinaryPath()).toBe(path.join(process.resourcesPath, 'freedom-ipfsd', binary));
});

test("the persistent process: serve, the profile's data directory, the lock directory, the policy and main's PID", () => {
  // Absolute, as main passes them: from freedom-ipfsd 0.6.0, serve refuses
  // a relative one (exit 64).
  const data = path.resolve('/profile/ipfs-data/freedom-ipfs');
  const locks = path.resolve('/app-data/Freedom/locks');
  expect(persistentArgs({ dataDir: data, lockDir: locks, network: DIRECT, parentPid: 42 })).toEqual(
    ['serve', '--data-dir', data, '--lock-dir', locks, '--network', 'direct', '--parent-pid', '42']
  );
  expect(persistentArgs({ dataDir: data, lockDir: locks, network: DIRECT }).at(-1)).toBe(
    String(process.pid)
  );
  // An IPv6 proxy goes in brackets (freedom-core design 0007, "Spawn").
  expect(
    persistentArgs({
      dataDir: data,
      lockDir: locks,
      network: { mode: 'socks5', ip: '::1', port: 9150 },
    }).slice(5, 7)
  ).toEqual(['--network', 'socks5:[::1]:9150']);
  expect(() => persistentArgs({ dataDir: data, lockDir: locks, network: null })).toThrow(
    'no network policy'
  );
});

test("the ephemeral process: serve --ephemeral, the policy and main's PID, with no data or lock directory", () => {
  expect(ephemeralArgs({ network: SOCKS5, parentPid: 42 })).toEqual([
    'serve',
    '--ephemeral',
    '--network',
    'socks5:127.0.0.1:9150',
    '--parent-pid',
    '42',
  ]);
  expect(ephemeralArgs({ network: DIRECT }).at(-1)).toBe(String(process.pid));
});

test('the client spawns under the policy it holds, set only while no process runs', async () => {
  const argsFor = (network) => ephemeralArgs({ network, parentPid: 1 });
  const client = new IpfsdClient({ kind: 'ephemeral', spawn: jest.fn(), command: 'x', argsFor });
  // No policy, no process: start refuses, and nothing is spawned.
  await expect(client.start()).rejects.toMatchObject({ code: 'ipfs_unavailable' });
  client.setNetwork(SOCKS5);
  expect(client.network).toEqual(SOCKS5);
  expect(client.args).toEqual(argsFor(SOCKS5));
  client.current = {};
  expect(() => client.setNetwork(DIRECT)).toThrow('a freedom-ipfsd process is running');
  expect(client.network).toEqual(SOCKS5);
});

test("ipfs.start and ipfs.stop: their params, their hang watchdogs, and a start's fence", () => {
  const client = new IpfsdClient({
    kind: 'ephemeral',
    spawn: jest.fn(),
    command: 'x',
    argsFor: () => [],
    network: DIRECT,
  });
  const requestTo = jest.spyOn(client, 'requestTo').mockResolvedValue({});
  const gen = {};
  const fence = () => true;
  client.startInstance(gen, { instance: 'e-1' }, { fence });
  client.stopInstance(gen, 'e-1');
  expect(requestTo.mock.calls).toEqual([
    [
      gen,
      'ipfs.start',
      { instance: 'e-1' },
      { caller: 'shell' },
      { watchdogMs: START_DEADLINE_MS + HANG_GRACE_MS, fence },
    ],
    [
      gen,
      'ipfs.stop',
      { instance: 'e-1' },
      { caller: 'shell' },
      { watchdogMs: STOP_DEADLINE_MS + HANG_GRACE_MS },
    ],
  ]);
  // The service's own bounds (0007, Methods): 10 s to start, 5 s to stop.
  expect(START_DEADLINE_MS).toBe(10_000);
  expect(STOP_DEADLINE_MS).toBe(5_000);
});

test('the handshake asks for stream frames, and grants them', () => {
  const service = ipfsdService('persistent', { network: DIRECT });
  expect(service.helloMethod).toBe('ipfs.hello');
  expect(service.helloParams({ shellVersion: '0.9.0' })).toEqual({
    protocol: 1,
    shell_version: '0.9.0',
    frames: ['stream'],
  });
  expect(service.streams(HELLO)).toBe(true);
  expect(service.fragments(HELLO)).toBe(false);
  expect(service.shutdownMethod).toBe('ipfs.shutdown');
  // 0007: main kills 5 s after ipfs.shutdown; 512 outstanding requests.
  expect(service.shutdownGraceMs).toBe(5_000);
  expect(SHUTDOWN_GRACE_MS).toBe(5_000);
  expect(service.maxPending).toBe(512);
  // The hang watchdogs: a head's headers_ms + 15 s, a stats call's 20 s.
  expect(HANG_GRACE_MS).toBe(15_000);
  expect(STATS_WATCHDOG_MS).toBe(20_000);
});

test("a valid hello: its public part; the wrong process's or policy's, or a malformed one, is refused", () => {
  expect(validHello(HELLO, 'persistent', DIRECT)).toEqual(HELLO);
  expect(ipfsdService('persistent', { network: DIRECT }).validHello(HELLO)).toEqual(HELLO);
  // From 0.5.0 the report carries the memory cap, which the hello keeps.
  const capped = { ...HELLO, confinement: { ...CONFINEMENT, memory_cap: 2147483648 } };
  expect(validHello(capped, 'persistent', DIRECT)).toStrictEqual(capped);
  expect(
    validHello({ ...HELLO, freedom_ipfs: { version: '0.4.6' }, extra: 1 }, 'persistent', DIRECT)
  ).toEqual({ ...HELLO, freedom_ipfs: { version: '0.4.6', git_commit: null } });
  // The policy the service reports back, read as it reads it: an
  // IPv4-mapped address is the IPv4 address it maps (design 0010).
  expect(
    validHello({ ...HELLO, network: SOCKS5 }, 'persistent', {
      mode: 'socks5',
      ip: '::ffff:127.0.0.1',
      port: 9150,
    })
  ).toMatchObject({ network: { mode: 'socks5', ip: '::ffff:127.0.0.1', port: 9150 } });

  for (const refused of [
    null,
    [],
    { ...HELLO, protocol: 2 },
    { ...HELLO, kind: 'ephemeral' },
    { ...HELLO, service_version: '' },
    { ...HELLO, service_version: 'a b' },
    { ...HELLO, freedom_ipfs: null },
    { ...HELLO, freedom_ipfs: { version: 7 } },
    { ...HELLO, freedom_ipfs: { version: '0.4.6', git_commit: 'not hex' } },
    // Another policy than main passed, or none.
    { ...HELLO, network: SOCKS5 },
    { ...HELLO, network: undefined },
    { ...HELLO, network: { mode: 'direct', extra: 1 } },
    // No confinement report, or a malformed one.
    { ...HELLO, confinement: undefined },
    { ...HELLO, confinement: { ...CONFINEMENT, files: 'mostly' } },
    { ...HELLO, confinement: { ...CONFINEMENT, mechanism: 'Landlock 4' } },
    { ...HELLO, confinement: { ...CONFINEMENT, gaps: 'signals' } },
  ]) {
    expect(validHello(refused, 'persistent', DIRECT)).toBeNull();
  }
  expect(
    validHello({ ...HELLO, network: SOCKS5 }, 'persistent', { ...SOCKS5, port: 9050 })
  ).toBeNull();
  expect(validHello({ ...HELLO, kind: 'ephemeral' }, 'ephemeral', DIRECT)).toMatchObject({
    kind: 'ephemeral',
  });
  expect(() => ipfsdService('other', { network: DIRECT })).toThrow('unknown freedom-ipfsd process');
});

test('hello must report the release main expects: the pinned one when packaged', () => {
  const other = { ...HELLO, service_version: '9.9.9' };
  expect(validHello(other, 'persistent', DIRECT, PINNED_IPFSD_VERSION)).toBeNull();
  expect(validHello(HELLO, 'persistent', DIRECT, PINNED_IPFSD_VERSION)).toEqual(HELLO);
  // With no version to expect, any well-formed one.
  expect(validHello(other, 'persistent', DIRECT, null)).toMatchObject({ service_version: '9.9.9' });
  expect(
    ipfsdService('persistent', {
      network: DIRECT,
      serviceVersion: PINNED_IPFSD_VERSION,
    }).validHello(other)
  ).toBeNull();

  const env = (vars) => ({ ...vars });
  expect(expectedServiceVersion({ packaged: true, env: env({}) })).toBe(PINNED_IPFSD_VERSION);
  // A packaged build honours no override.
  expect(expectedServiceVersion({ packaged: true, env: env({ FREEDOM_IPFSD_PATH: '/x' }) })).toBe(
    PINNED_IPFSD_VERSION
  );
  expect(expectedServiceVersion({ packaged: false, env: env({}) })).toBe(PINNED_IPFSD_VERSION);
  // A development build checks the release it fetched, and nothing for a
  // binary of its own or `latest`.
  expect(
    expectedServiceVersion({
      packaged: false,
      env: env({ FREEDOM_IPFSD_RELEASE_TAG: 'ipfsd-v9.8.7' }),
    })
  ).toBe('9.8.7');
  expect(
    expectedServiceVersion({ packaged: false, env: env({ FREEDOM_IPFSD_RELEASE_TAG: 'latest' }) })
  ).toBeNull();
  expect(
    expectedServiceVersion({ packaged: false, env: env({ FREEDOM_IPFSD_PATH: '/x' }) })
  ).toBeNull();
  // The client checks what it was given, or the expected one.
  const client = new IpfsdClient({ argsFor: () => [], network: DIRECT, serviceVersion: '0.1.0' });
  expect(client.policy.serviceVersion).toBe('0.1.0');
});

test('the confinement report: its public part, and what a log line carries', () => {
  const report = {
    ...CONFINEMENT,
    reasons: { network: 'TCP rules need Landlock ABI 4', other: 'dropped' },
    extra: 1,
  };
  expect(validConfinement(report)).toEqual({
    ...CONFINEMENT,
    reasons: { network: 'TCP rules need Landlock ABI 4' },
  });
  // glibc's resolver, or freedom-ipfsd's own over resolv.conf or its
  // fallback, whose reason is kept.
  for (const resolution of ['system', 'files_only', 'resolv_conf', 'fallback']) {
    expect(validConfinement({ ...CONFINEMENT, resolution })).toMatchObject({ resolution });
  }
  const why = "the system's DNS configuration couldn't be parsed: …";
  expect(
    validConfinement({ ...CONFINEMENT, resolution: 'fallback', reasons: { resolution: why } })
  ).toMatchObject({ resolution: 'fallback', reasons: { resolution: why } });
  // Off Linux in direct mode, no resolution.
  expect(validConfinement({ ...CONFINEMENT, resolution: undefined })).toMatchObject({
    resolution: null,
  });
  for (const refused of [
    null,
    { ...CONFINEMENT, resolution: 'dns' },
    { ...CONFINEMENT, reasons: { files: 7 } },
    { ...CONFINEMENT, gaps: Array(17).fill('signals') },
  ]) {
    expect(validConfinement(refused)).toBeNull();
  }
  expect(confinementLog({ ...CONFINEMENT, reasons: { files: 'a path' } })).toEqual({
    mechanism: 'landlock-4+seccomp',
    files: 'enforced',
    exec: 'enforced',
    ipc: 'partial',
    network: 'none',
    gaps: ['signals'],
    resolution: 'system',
  });
});

test('the memory cap (design 0010): kept as read back, null with its reason, and left out where the report has none', () => {
  const GIB2 = 2147483648;
  // Linux's RLIMIT_DATA or Windows's job limit, as read back: 2 GiB, or a
  // lower limit the process inherited and kept.
  for (const cap of [GIB2, 1073741824]) {
    expect(validConfinement({ ...CONFINEMENT, memory_cap: cap })).toStrictEqual({
      ...CONFINEMENT,
      memory_cap: cap,
    });
  }
  // macOS: none, and why.
  const unsupported = 'unsupported: macOS has no reliable per-process memory cap';
  expect(
    validConfinement({
      ...CONFINEMENT,
      mechanism: 'seatbelt',
      memory_cap: null,
      reasons: { memory_cap: unsupported },
    })
  ).toStrictEqual({
    ...CONFINEMENT,
    mechanism: 'seatbelt',
    memory_cap: null,
    reasons: { memory_cap: unsupported },
  });
  // A report from before the cap, or a process whose policy has none (the
  // core's): no field, in the public part either.
  expect(validConfinement(CONFINEMENT)).toStrictEqual(CONFINEMENT);
  expect(Object.hasOwn(validConfinement(CONFINEMENT), 'memory_cap')).toBe(false);
  for (const cap of ['2147483648', -1, 1.5, 2 ** 53, {}]) {
    expect(validConfinement({ ...CONFINEMENT, memory_cap: cap })).toBeNull();
  }
  expect(
    validConfinement({ ...CONFINEMENT, memory_cap: null, reasons: { memory_cap: 7 } })
  ).toBeNull();
  // The log line carries the cap, null too, and no field where none came.
  expect(confinementLog(validConfinement({ ...CONFINEMENT, memory_cap: GIB2 }))).toEqual({
    mechanism: 'landlock-4+seccomp',
    files: 'enforced',
    exec: 'enforced',
    ipc: 'partial',
    network: 'none',
    gaps: ['signals'],
    resolution: 'system',
    memory_cap: GIB2,
  });
  expect(confinementLog({ ...CONFINEMENT, memory_cap: null })).toMatchObject({
    memory_cap: null,
  });
  expect(Object.hasOwn(confinementLog(CONFINEMENT), 'memory_cap')).toBe(false);
});

test("Windows's report from freedom-ipfsd 0.4.0: the job, its gap, and no mitigations in the public part", () => {
  // Design 0010, step 1 (D4): a job that allows one process, with
  // `parent_process` left open, and files and local IPC waiting for a
  // restricted token. The mitigations, and a missing one's reason, stay
  // out of the public part.
  const later = 'needs a restricted token or AppContainer, a later step (design 0010, D4)';
  const job = {
    mechanism: 'job',
    files: 'unavailable',
    exec: 'partial',
    ipc: 'unavailable',
    network: 'none',
    gaps: ['parent_process'],
    reasons: { files: later, ipc: later, image_load: 'unknown policy' },
    mitigations: { dynamic_code: 'set', extension_points: 'set', image_load: 'missing' },
  };
  const { mitigations, ...reported } = job;
  expect(mitigations).toBeDefined();
  expect(validConfinement(job)).toEqual({
    ...reported,
    reasons: { files: later, ipc: later },
    resolution: null,
  });
  // In socks5 mode the service's gate enforces the policy.
  const gate = 'no per-process network rule on Windows without AppContainer';
  expect(
    validConfinement({
      ...job,
      network: 'unavailable',
      reasons: { ...job.reasons, network: gate },
    })
  ).toMatchObject({ network: 'unavailable', reasons: { network: gate } });
  // A job refused from outside: no mechanism, and `exec` blocked.
  expect(
    validConfinement({
      ...job,
      mechanism: 'none',
      exec: 'blocked',
      gaps: [],
      reasons: { ...job.reasons, exec: 'nesting refused' },
    })
  ).toMatchObject({ mechanism: 'none', exec: 'blocked', gaps: [] });
  expect(confinementLog(validConfinement(job))).toEqual({
    mechanism: 'job',
    files: 'unavailable',
    exec: 'partial',
    ipc: 'unavailable',
    network: 'none',
    gaps: ['parent_process'],
    resolution: null,
  });
});

/** A client on Windows over a fake process whose hello reports
 * `confinement`: the persistent one with main's absolute directories, or
 * the ephemeral one. */
function windowsClient(kind, network, confinement) {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const fake = fakeIpfsd({
    hello: (message, child) => child.result(message.id, { ...helloFor(child.args), confinement }),
  });
  const argsFor = (policy) =>
    kind === 'persistent'
      ? persistentArgs({ dataDir: WIN_DATA_DIR, lockDir: WIN_LOCK_DIR, network: policy })
      : ephemeralArgs({ network: policy });
  const client = new IpfsdClient({
    kind,
    network,
    argsFor,
    command: 'C:\\Program Files\\Freedom\\resources\\freedom-ipfsd\\freedom-ipfsd.exe',
    spawn: fake.spawn,
    shellVersion: '9.9.9',
    serviceVersion: PINNED_IPFSD_VERSION,
    log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  });
  return { client, fake };
}

test("Windows's step-2 report from freedom-ipfsd 0.6.0: the token, its gaps and memory cap; no walk or mitigations in the public part", async () => {
  const ipc =
    "the restricted token limits local IPC only through each object's ACL: system pipes and RPC that grant Users or Everyone stay reachable, so nothing is claimed (design 0010, D4)";
  const processes = {
    'persistent, direct': ['persistent', DIRECT, 'none', { ipc }, { changed: 1 }],
    'ephemeral, socks5': [
      'ephemeral',
      SOCKS5,
      'unavailable',
      { ipc, network: NO_NETWORK_RULE },
      { changed: 0 },
    ],
  };
  expect(Object.keys(STEP2_REPORTS)).toEqual(Object.keys(processes));
  for (const [name, line] of Object.entries(STEP2_REPORTS)) {
    const confinement = JSON.parse(line);
    const [kind, network, networkStatus, reasons, walked] = processes[name];
    // What the service sent besides the public part: the walk (for the
    // service's own log) and the mitigations.
    const { walk, mitigations, ...reported } = confinement;
    expect([name, walk]).toEqual([
      name,
      {
        ...walked,
        skipped: 0,
        reparse_points: 0,
        linked_outside: 0,
        refused: 0,
        without_acls: 0,
        finished: true,
      },
    ]);
    expect(mitigations).toEqual({
      dynamic_code: 'set',
      extension_points: 'set',
      image_load: 'set',
    });
    const kept = {
      mechanism: 'restricted-token+job',
      files: 'partial',
      exec: 'partial',
      ipc: 'unavailable',
      network: networkStatus,
      gaps: ['acl_grants', 'attributes', 'parent_process'],
      reasons,
      // Off Linux, no resolution.
      resolution: null,
      memory_cap: 2147483648,
    };
    expect([name, validConfinement(confinement)]).toEqual([name, kept]);
    expect([name, validConfinement(confinement)]).toEqual([
      name,
      { ...reported, resolution: null },
    ]);
    expect(Object.hasOwn(validConfinement(confinement), 'walk')).toBe(false);
    expect(Object.hasOwn(validConfinement(confinement), 'mitigations')).toBe(false);
    expect(confinementLog(validConfinement(confinement))).toEqual({
      mechanism: 'restricted-token+job',
      files: 'partial',
      exec: 'partial',
      ipc: 'unavailable',
      network: networkStatus,
      gaps: ['acl_grants', 'attributes', 'parent_process'],
      resolution: null,
      memory_cap: 2147483648,
    });
    // The process's hello, as main validates it.
    const hello = {
      ...HELLO,
      kind,
      network,
      confinement,
    };
    expect([name, validHello(hello, kind, network, PINNED_IPFSD_VERSION)]).toEqual([
      name,
      { ...HELLO, kind, network, confinement: kept },
    ]);
    // Main's state for the process, on Windows: the hello it keeps names
    // the token.
    const { client, fake } = windowsClient(kind, network, confinement);
    await expect(client.start()).resolves.toMatchObject({ kind, confinement: kept });
    expect([name, client.hello.confinement]).toEqual([name, kept]);
    const [{ args }] = fake.spawned;
    if (kind === 'persistent') {
      expect(args.slice(0, 5)).toEqual([
        'serve',
        '--data-dir',
        WIN_DATA_DIR,
        '--lock-dir',
        WIN_LOCK_DIR,
      ]);
      expect([WIN_DATA_DIR, WIN_LOCK_DIR].every((dir) => path.win32.isAbsolute(dir))).toBe(true);
    } else {
      expect(args).not.toContain('--data-dir');
      expect(args).not.toContain('--lock-dir');
    }
    await client.stop();
  }
});

test("Windows's step-1 fallback from freedom-ipfsd 0.6.0 is still taken, and named as step 1: the job alone", async () => {
  const { mitigations, ...reported } = STEP1_FALLBACK;
  expect(mitigations).toBeDefined();
  const step1 = { ...reported, resolution: null };
  expect(validConfinement(STEP1_FALLBACK)).toEqual(step1);
  expect(confinementLog(validConfinement(STEP1_FALLBACK))).toEqual({
    mechanism: 'job',
    files: 'unavailable',
    exec: 'partial',
    ipc: 'unavailable',
    network: 'none',
    gaps: ['parent_process'],
    resolution: null,
    memory_cap: 2147483648,
  });
  // The persistent process's walk stopped unfinished (its first walk over
  // a large data directory, R6): `files` blocked, with the broker's reason.
  const unfinished =
    'the ACL walk of the read-write grants stopped unfinished: its time budget ran out, after writing 4096 entries; the next start resumes it; served on step 1';
  const blocked = {
    ...STEP1_FALLBACK,
    files: 'blocked',
    reasons: { ...STEP1_FALLBACK.reasons, files: unfinished },
  };
  expect(validConfinement(blocked)).toMatchObject({
    mechanism: 'job',
    files: 'blocked',
    reasons: { files: unfinished },
  });
  for (const confinement of [STEP1_FALLBACK, blocked]) {
    const { client } = windowsClient('persistent', DIRECT, confinement);
    await expect(client.start()).resolves.toMatchObject({
      confinement: { mechanism: 'job', files: confinement.files },
    });
    expect(client.hello.confinement.mechanism).toBe('job');
    expect(client.hello.confinement.reasons.files).toBe(confinement.reasons.files);
    await client.stop();
  }
});

test("outside Electron (a script), `require('electron')` has no app: the dev path, and the override", () => {
  jest.isolateModules(() => {
    // What the electron package exports to plain Node: its binary's path.
    // (Inside isolateModules, a doMock doesn't override this file's
    // jest.mock once electron is loaded: the registry starts empty here.)
    jest.resetModules();
    jest.doMock('electron', () => '/path/to/electron', { virtual: true });
    expect(require('electron')).toBe('/path/to/electron');
    const { getIpfsdBinaryPath: resolve } = require('./ipfsd-client');
    delete process.env.FREEDOM_IPFSD_PATH;
    expect(resolve()).toContain(
      path.join(
        'freedom-ipfsd-bin',
        `${{ darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform]}-${process.arch}`
      )
    );
    process.env.FREEDOM_IPFSD_PATH = path.join('custom', 'freedom-ipfsd');
    expect(resolve()).toBe(process.env.FREEDOM_IPFSD_PATH);
  });
});

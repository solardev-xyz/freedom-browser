const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter: MockEventEmitter } = require('events');

const mockDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-bridge-data-'));
const mockHandlers = new Map();
const mockIpcMain = { handle: jest.fn((channel, fn) => mockHandlers.set(channel, fn)) };

const mockExecFile = jest.fn((command, args, options, callback) => {
  const cb = typeof options === 'function' ? options : callback;
  let stdout = '';
  if (command === 'git' && args[0] === '--version') stdout = 'git version 2.50.0\n';
  if (command === 'git' && args[0] === 'symbolic-ref') stdout = 'main\n';
  cb(null, { stdout, stderr: '' });
});

// The node's calls (radicle-embedded.js): its collected `list_repos`, the
// value handed to the bridge's scope (`mockRepos` unless a test answers),
// and the import, radicle-manager's one-shot import process.
let mockRepos = [];
const mockEmbedded = {
  callScoped: jest.fn(async (op, _args, scope) => {
    if (op !== 'list_repos') throw new Error(`unexpected collected read ${op}`);
    return scope(mockRepos, { signal: null, bytes: 1 });
  }),
  importRepo: jest.fn(async () => ({ rid: 'rad:z6mkt4nativeimport123' })),
};

jest.mock('electron', () => ({ ipcMain: mockIpcMain }));
jest.mock('child_process', () => ({ execFile: mockExecFile }));
jest.mock('./radicle-manager', () => ({
  // freedom-radicled is there, its node runs, and no generation runs with a
  // throwaway key (plan B10).
  checkBinary: jest.fn(() => true),
  radicleImportPending: jest.fn(() => false),
  radicleWriteRefusal: jest.fn(() => null),
  getCurrentStatus: jest.fn(() => ({ status: 'running', error: null })),
  isDisabledForProfile: jest.fn(() => false),
  STATUS: { RUNNING: 'running' },
}));
jest.mock('./radicle-embedded', () => mockEmbedded);
jest.mock('./profile-paths', () => ({
  prepareRadicleDataDir: jest.fn(async () => mockDataDir),
}));
// The private-window refusal of imports is radicle-service-import.test.js's;
// here a sender is private only when the test says so.
jest.mock('./private/private-sender', () => ({
  isPrivateSender: (event) => event?.private === true,
}));
jest.mock('https', () => ({
  request: jest.fn((_url, _opts, callback) => {
    const response = new MockEventEmitter();
    response.statusCode = 200;
    response.resume = jest.fn();
    queueMicrotask(() => callback(response));
    return Object.assign(new MockEventEmitter(), { end: jest.fn(), destroy: jest.fn() });
  }),
  get: jest.fn((_url, _opts, callback) => {
    const response = new MockEventEmitter();
    queueMicrotask(() => {
      callback(response);
      response.emit('data', JSON.stringify({ description: 'Native project' }));
      response.emit('end');
    });
    return Object.assign(new MockEventEmitter(), { destroy: jest.fn() });
  }),
}));

const IPC = require('../shared/ipc-channels');
const { registerGithubBridgeIpc, validateGitHubUrl, cleanupTempDirs } = require('./github-bridge');
const manager = require('./radicle-manager');

beforeAll(() => registerGithubBridgeIpc());
afterEach(() => {
  jest.clearAllMocks();
  mockRepos = [];
});
afterAll(() => {
  cleanupTempDirs();
  fs.rmSync(mockDataDir, { recursive: true, force: true });
});

/** The clone directory the import's `git clone` wrote into, if it ran. */
const cloneDir = () => {
  const call = mockExecFile.mock.calls.find(
    ([command, args]) => command === 'git' && args[0] === 'clone'
  );
  return call ? path.dirname(call[1][2]) : null;
};

test('validates GitHub URLs and shorthand', () => {
  expect(validateGitHubUrl('https://github.com/openai/project')).toMatchObject({
    valid: true, owner: 'openai', repo: 'project',
  });
  expect(validateGitHubUrl('openai/project')).toMatchObject({ valid: true });
  expect(validateGitHubUrl('not a repo')).toMatchObject({ valid: false });
});

// Security scan S-4 (#636): a dot-only owner/repo would make the import's
// repoDir = path.join(clonePath, repo) resolve to the temp clone dir or its
// parent. '.git' is stripped after the match, so 'x/..git' leaves '.'.
const DOT_ONLY_INPUTS = [
  'https://github.com/x/.',
  'https://github.com/x/..',
  'https://github.com/x/...',
  'https://github.com/x/..git',
  'https://github.com/x/...git',
  'https://github.com/x/../',
  'https://github.com/./repo',
  'https://github.com/../repo',
  'x/.',
  'x/..',
  'x/...',
  'x/..git',
  '../repo',
];

test.each(DOT_ONLY_INPUTS)('rejects dot-only owner/repo names: %s', (input) => {
  expect(validateGitHubUrl(input)).toMatchObject({
    valid: false,
    error: { code: 'INVALID_URL_FORMAT' },
  });
});

test('still accepts names that merely contain dots', () => {
  expect(validateGitHubUrl('https://github.com/x/.github')).toMatchObject({
    valid: true, repo: '.github',
  });
  expect(validateGitHubUrl('x/a..b.git')).toMatchObject({ valid: true, repo: 'a..b' });
  expect(validateGitHubUrl('x/.hidden')).toMatchObject({ valid: true, repo: '.hidden' });
});

test.each(DOT_ONLY_INPUTS.filter((input) => input.startsWith('https://')))(
  'import and bridge check refuse dot-only names before cloning: %s',
  async (input) => {
    const sender = { isDestroyed: () => false, send: jest.fn() };
    await expect(
      mockHandlers.get(IPC.GITHUB_BRIDGE_IMPORT)({ sender }, input)
    ).resolves.toMatchObject({ success: false, error: { code: 'INVALID_URL_FORMAT' } });
    await expect(
      mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, input)
    ).resolves.toMatchObject({ success: false, error: { code: 'INVALID_URL_FORMAT' } });
    expect(mockExecFile).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['clone']),
      expect.anything(),
      expect.anything()
    );
    expect(mockEmbedded.importRepo).not.toHaveBeenCalled();
  }
);

test('bridge check keeps a repo named .git instead of stripping it to empty', async () => {
  expect(validateGitHubUrl('https://github.com/x/.git')).toMatchObject({
    valid: true, owner: 'x', repo: '.git',
  });
  mockRepos = [
    { rid: 'rad:z6mkt4unrelated123', description: 'Imported from github.com/x/other' },
  ];
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, 'https://github.com/x/.git')
  ).resolves.toEqual({ success: true, bridged: false });
  expect(mockEmbedded.callScoped).toHaveBeenCalledWith('list_repos', {}, expect.any(Function));
});

// The bridge's availability (plan B14): git, the freedom-radicled binary and
// a running node, which an import in progress stops for its while.
describe('the import prerequisites', () => {
  const prerequisites = () => mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_PREREQUISITES)({});
  afterEach(() => {
    manager.checkBinary.mockReturnValue(true);
    manager.radicleImportPending.mockReturnValue(false);
    manager.getCurrentStatus.mockReturnValue({ status: 'running', error: null });
  });

  test('git, the freedom-radicled binary and a running node', async () => {
    await expect(prerequisites()).resolves.toMatchObject({
      success: true,
      gitVersion: 'git version 2.50.0',
    });
  });

  test('without the freedom-radicled binary: refused, at the Radicle step', async () => {
    manager.checkBinary.mockReturnValue(false);
    await expect(prerequisites()).resolves.toEqual({
      success: false,
      error: { code: 'RADICLE_BINARY_MISSING', message: 'freedom-radicled binary not found' },
      step: 'checking-radicle',
    });
  });

  test('a node that is not running is refused, unless an import has stopped it', async () => {
    manager.getCurrentStatus.mockReturnValue({ status: 'stopped', error: null });
    await expect(prerequisites()).resolves.toEqual({
      success: false,
      error: { code: 'RADICLE_NOT_RUNNING', message: 'Radicle node is not running' },
      step: 'checking-radicle',
    });
    manager.radicleImportPending.mockReturnValue(true);
    await expect(prerequisites()).resolves.toMatchObject({ success: true });
  });
});

test('detects repositories by the persisted source description', async () => {
  mockRepos = [
    { rid: 'rad:z6mkt4existing123', description: 'Imported from github.com/openai/project' },
  ];
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, 'https://github.com/openai/project')
  ).resolves.toMatchObject({ success: true, bridged: true, rid: 'z6mkt4existing123' });
});

test("imports a GitHub checkout through the node's import, cloned outside the profile", async () => {
  const sender = { isDestroyed: () => false, send: jest.fn() };
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_IMPORT)(
      { sender },
      'https://github.com/openai/native-project'
    )
  ).resolves.toEqual({
    success: true,
    rid: 'z6mkt4nativeimport123',
    name: 'native-project',
    owner: 'openai',
    description: 'Native project',
  });
  expect(mockEmbedded.importRepo).toHaveBeenCalledWith(
    expect.stringContaining('native-project'),
    'native-project',
    'Native project',
    'main'
  );
  // The clone is in the OS's temporary directory, named by its real path
  // (freedom-core design 0010, D5), and the import is handed its checkout.
  const [repoDir] = mockEmbedded.importRepo.mock.calls[0];
  expect(path.dirname(repoDir)).toBe(cloneDir());
  expect(path.dirname(cloneDir())).toBe(fs.realpathSync.native(os.tmpdir()));
  expect(path.basename(cloneDir())).toMatch(/^freedom-github-bridge-/);
  // The clone's temp dir is removed (asynchronously, #513) before the import
  // resolves.
  expect(fs.existsSync(cloneDir())).toBe(false);
});

test('does not report success or persist a bridge when the import returns an invalid RID', async () => {
  mockEmbedded.importRepo.mockResolvedValueOnce({ rid: 'not-a-radicle-id' });
  const sender = { isDestroyed: () => false, send: jest.fn() };
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_IMPORT)(
      { sender },
      'https://github.com/openai/invalid-native-project'
    )
  ).resolves.toMatchObject({
    success: false,
    error: { code: 'IMPORT_FAILED' },
  });
  expect(sender.send).not.toHaveBeenCalledWith(
    IPC.GITHUB_BRIDGE_PROGRESS,
    expect.objectContaining({ step: 'success' })
  );
});

// Plan B10 (freedom-core design 0008, `needs_vault`): while the running
// generation has a throwaway key, the import is refused in main before
// anything is sent.
describe('a node running with a throwaway key (radicled B10)', () => {
  const THROWAWAY_KEY = {
    reason: 'needs_vault',
    message: "Radicle is running with a throwaway key and can't publish. Restart Radicle once your identity is set up.",
  };
  const cloned = () =>
    mockExecFile.mock.calls.some(([command, args]) => command === 'git' && args[0] === 'clone');

  afterEach(() => {
    manager.radicleWriteRefusal.mockReset();
    manager.radicleWriteRefusal.mockReturnValue(null);
  });

  test('the prerequisites refuse it, and the import clones and imports nothing', async () => {
    manager.radicleWriteRefusal.mockReturnValue(THROWAWAY_KEY);
    await expect(mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_PREREQUISITES)()).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NEEDS_VAULT', message: THROWAWAY_KEY.message },
      step: 'checking-radicle',
    });
    const sender = { isDestroyed: () => false, send: jest.fn() };
    await expect(
      mockHandlers.get(IPC.GITHUB_BRIDGE_IMPORT)({ sender }, 'https://github.com/openai/native-project')
    ).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NEEDS_VAULT', message: THROWAWAY_KEY.message },
      step: 'checking-radicle',
    });
    expect(cloned()).toBe(false);
    expect(mockEmbedded.importRepo).not.toHaveBeenCalled();
  });

  test('a restart with a throwaway key during the clone: refused before the import, and the clone is removed', async () => {
    mockExecFile.mockImplementationOnce((command, args, options, callback) => {
      // git --version, as before.
      (typeof options === 'function' ? options : callback)(null, { stdout: 'git version 2.50.0\n', stderr: '' });
    });
    mockExecFile.mockImplementationOnce((command, args, options, callback) => {
      // The clone: the node restarts meanwhile, with no vault.
      manager.radicleWriteRefusal.mockReturnValue(THROWAWAY_KEY);
      (typeof options === 'function' ? options : callback)(null, { stdout: '', stderr: '' });
    });
    const sender = { isDestroyed: () => false, send: jest.fn() };
    await expect(
      mockHandlers.get(IPC.GITHUB_BRIDGE_IMPORT)({ sender }, 'https://github.com/openai/native-project')
    ).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NEEDS_VAULT', message: THROWAWAY_KEY.message },
      step: 'initializing',
    });
    expect(cloned()).toBe(true);
    expect(mockEmbedded.importRepo).not.toHaveBeenCalled();
    expect(sender.send).toHaveBeenCalledWith(IPC.GITHUB_BRIDGE_PROGRESS, {
      step: 'error',
      message: THROWAWAY_KEY.message,
    });
    expect(fs.existsSync(cloneDir())).toBe(false);
  });
});

// The "already bridged" lookup by description (freedom-core design 0008,
// "JSON results": the bridge is the caller of the collected `list_repos`).
// The listing is matched in its scope, from which only the RID leaves; a
// listing that can't be read is a failure, not "not bridged".
describe('the lookup by description', () => {
  const check = (url) => mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, url);
  const remembered = () => {
    const mapPath = path.join(mockDataDir, 'github-bridge-map.json');
    return fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
  };
  const READ_FAILED = {
    success: false,
    error: {
      code: 'BRIDGE_CHECK_FAILED',
      message: 'Could not read the Radicle repositories to check for an existing bridge',
    },
  };
  // A read's failure, as the node words it: it can name the Radicle
  // storage.
  const readError = () =>
    Object.assign(new Error("failed to open '/home/alice/.radicle/storage': Permission denied"), {
      code: 'failed',
    });
  let warn;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  describe('the listing, matched in its scope', () => {
    /** The answers the bridge's scope gave, in order. */
    let answers;
    beforeEach(() => {
      answers = [];
    });
    /** The collected `list_repos` holding `repos`, handed to the scope. */
    const listing = (repos) =>
      mockEmbedded.callScoped.mockImplementationOnce(async (_op, _args, scope) => {
        const answer = await scope(repos, { signal: null, bytes: 1 });
        answers.push(answer);
        return answer;
      });

    test('a repository whose map entry is missing is found by its description, matched in the scope, and remembered', async () => {
      listing([
        { rid: 'rad:z6mkt4svcother123', description: 'Imported from github.com/svc/other' },
        // No RID: passed over, as before.
        { description: 'Imported from github.com/svc/mirror' },
        { rid: 'rad:z6mkt4svcmirror123', description: 'Imported from GitHub.com/Svc/Mirror' },
        { rid: 'rad:z6mkt4svcsecond123', description: 'github.com/svc/mirror, again' },
      ]);

      await expect(check('https://github.com/svc/mirror')).resolves.toEqual({
        success: true,
        bridged: true,
        rid: 'z6mkt4svcmirror123',
      });
      expect(mockEmbedded.callScoped).toHaveBeenCalledWith('list_repos', {}, expect.any(Function));
      // Only the RID left the scope.
      expect(answers).toEqual(['z6mkt4svcmirror123']);
      expect(remembered()).toMatchObject({ 'svc/mirror': 'z6mkt4svcmirror123' });
      // Remembered: the next lookup reads nothing.
      await expect(check('https://github.com/Svc/Mirror')).resolves.toEqual({
        success: true,
        bridged: true,
        rid: 'z6mkt4svcmirror123',
      });
      expect(mockEmbedded.callScoped).toHaveBeenCalledTimes(1);
    });

    test('a listing that names no such repository: not bridged', async () => {
      listing([{ rid: 'rad:z6mkt4svcother123', description: 'Imported from github.com/svc/other' }]);
      await expect(check('https://github.com/svc/absent')).resolves.toEqual({
        success: true,
        bridged: false,
      });
      expect(answers).toEqual([null]);
    });

    test('a listing that fails to read is a failure, with only its code logged, and nothing remembered', async () => {
      mockEmbedded.callScoped.mockRejectedValueOnce(readError());
      await expect(check('https://github.com/svc/unread')).resolves.toEqual(READ_FAILED);
      expect(warn).toHaveBeenCalledWith(
        '[GitHubBridge] Could not list the Radicle repositories:',
        'failed'
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('/home/alice');
      expect(remembered()).not.toHaveProperty('svc/unread');
    });
  });
});

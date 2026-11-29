const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter: MockEventEmitter } = require('events');

const mockDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-github-bridge-'));
const mockTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-github-import-'));
const mockHandlers = new Map();
const mockIpcMain = { handle: jest.fn((channel, fn) => mockHandlers.set(channel, fn)) };

const mockExecFile = jest.fn((command, args, options, callback) => {
  const cb = typeof options === 'function' ? options : callback;
  let stdout = '';
  if (command === 'git' && args[0] === '--version') stdout = 'git version 2.50.0\n';
  if (command === 'git' && args[0] === 'symbolic-ref') stdout = 'main\n';
  cb(null, { stdout, stderr: '' });
});

const mockEmbedded = {
  isAvailable: jest.fn(() => true),
  listRepos: jest.fn(async () => []),
  importRepo: jest.fn(async () => ({ rid: 'rad:z6mkt4nativeimport123' })),
};

jest.mock('electron', () => ({ ipcMain: mockIpcMain }));
jest.mock('child_process', () => ({ execFile: mockExecFile }));
jest.mock('./radicle-manager', () => ({
  // The add-on: no service generation, so no write refusal (plan B10).
  activeRadicleIdentity: jest.fn(() => null),
  radicleWriteRefusal: jest.fn(() => null),
  getRadicleDataPath: jest.fn(() => mockDataDir),
  getCurrentStatus: jest.fn(() => ({ status: 'running', error: null })),
  isDisabledForProfile: jest.fn(() => false),
  STATUS: { RUNNING: 'running' },
}));
jest.mock('./radicle-embedded', () => mockEmbedded);
jest.mock('./profile-paths', () => ({
  createProfileTempDir: jest.fn(() =>
    require('fs').mkdtempSync(require('path').join(mockTempRoot, 'run-'))
  ),
  prepareRadicleDataDir: jest.fn(async () => mockDataDir),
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

// The add-on's tests select it (FREEDOM_RADICLE_BACKEND=addon, development
// builds' rollback): freedom-radicled is the default (freedom-core design
// 0008, step 7; the radicled step-5 plan's B16). The service's own tests are
// radicle-service-*.test.js.
const originalRadicleBackend = process.env.FREEDOM_RADICLE_BACKEND;
beforeEach(() => {
  process.env.FREEDOM_RADICLE_BACKEND = 'addon';
});
afterAll(() => {
  if (originalRadicleBackend === undefined) delete process.env.FREEDOM_RADICLE_BACKEND;
  else process.env.FREEDOM_RADICLE_BACKEND = originalRadicleBackend;
});

beforeAll(() => registerGithubBridgeIpc());
afterEach(() => jest.clearAllMocks());
afterAll(() => {
  cleanupTempDirs();
  fs.rmSync(mockDataDir, { recursive: true, force: true });
  fs.rmSync(mockTempRoot, { recursive: true, force: true });
});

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
  mockEmbedded.listRepos.mockResolvedValueOnce([
    { rid: 'rad:z6mkt4unrelated123', description: 'Imported from github.com/x/other' },
  ]);
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, 'https://github.com/x/.git')
  ).resolves.toEqual({ success: true, bridged: false });
});

test('native addon is the only Radicle import prerequisite', async () => {
  await expect(mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_PREREQUISITES)()).resolves.toMatchObject({
    success: true,
    gitVersion: 'git version 2.50.0',
  });
});

test('detects native repositories by the persisted source description', async () => {
  mockEmbedded.listRepos.mockResolvedValueOnce([
    { rid: 'rad:z6mkt4existing123', description: 'Imported from github.com/openai/project' },
  ]);
  await expect(
    mockHandlers.get(IPC.GITHUB_BRIDGE_CHECK_EXISTING)(null, 'https://github.com/openai/project')
  ).resolves.toMatchObject({ success: true, bridged: true, rid: 'z6mkt4existing123' });
});

test('imports a GitHub checkout directly through libradicle', async () => {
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
  // The clone's temp dir is removed (asynchronously, #513) before the import
  // resolves.
  expect(fs.readdirSync(mockTempRoot)).toEqual([]);
});

test('does not report success or persist a bridge when native import returns an invalid RID', async () => {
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

// Plan B10 (freedom-core design 0008, `needs_vault`): under the Radicle
// service, while the running generation has a throwaway key, the import is
// refused in main before anything is sent.
describe('a node running with a throwaway key (radicled B10)', () => {
  const manager = require('./radicle-manager');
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
    expect(fs.readdirSync(mockTempRoot)).toEqual([]);
  });
});

// The "already bridged" lookup by description (freedom-core design 0008,
// "JSON results": the bridge is the caller of the collected `list_repos`).
// On the Radicle service the listing is matched in its scope, from which
// only the RID leaves; on either backend a listing that can't be read is a
// failure, not "not bridged".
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
  // A read's failure, as the service or the add-on words it: it can name
  // the Radicle storage.
  const readError = () =>
    Object.assign(new Error("failed to open '/home/alice/.radicle/storage': Permission denied"), {
      code: 'failed',
    });
  let warn;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  describe('on the service', () => {
    /** The answers the bridge's scope gave, in order. */
    let answers;
    beforeEach(() => {
      process.env.FREEDOM_RADICLE_BACKEND = 'service';
      answers = [];
      mockEmbedded.callScoped = jest.fn();
    });
    afterEach(() => {
      delete mockEmbedded.callScoped;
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
      expect(mockEmbedded.listRepos).not.toHaveBeenCalled();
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

  test('on the add-on, a listing that fails to read is a failure too', async () => {
    mockEmbedded.listRepos.mockRejectedValueOnce(readError());
    await expect(check('https://github.com/addon/unread')).resolves.toEqual(READ_FAILED);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/home/alice');
  });
});

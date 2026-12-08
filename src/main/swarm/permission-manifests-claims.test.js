// R5-F1: permission-manifests against the real swarm-permissions store. A
// disconnect that couldn't park an origin's batch claims (claims file
// unreadable) used to throw inside runTransaction, leaving a journal entry
// that recoverPending replayed, and threw on, at every later manifest call
// and at startup.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ipcHandlers = {};
jest.mock('electron', () => ({
  app: { getPath: jest.fn() },
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
}));
jest.mock('./bzz-protocol', () => ({ handleBzzRequest: jest.fn() }));

const { app } = require('electron');
const permissions = require('./swarm-permissions');
const feeds = require('./feed-store');
const manifests = require('./permission-manifests');

let tempDir;
let errorSpy;
let logSpy;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-claims-'));
  app.getPath.mockReturnValue(tempDir);
  permissions._resetCache();
  manifests._resetForTests();
  for (const key of Object.keys(ipcHandlers)) delete ipcHandlers[key];
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
  jest.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test.each([
  [
    'unparsable',
    () => fs.writeFileSync(path.join(tempDir, 'swarm-storage-claims.json'), '{"a.exa'),
  ],
  [
    'unreadable',
    () => {
      const claimsPath = path.join(tempDir, 'swarm-storage-claims.json');
      fs.writeFileSync(claimsPath, '{}');
      const realRead = fs.readFileSync;
      jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
        if (file === claimsPath) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return realRead(file, ...rest);
      });
    },
  ],
])('a disconnect with an %s claims file completes and leaves no journal', (_label, breakClaims) => {
  const batchId = 'ab'.repeat(32);
  permissions.grantPermission('site.example');
  feeds.grantFeedAccess('site.example');
  permissions.grantStorage('site.example');
  permissions.recordStorageBatch('site.example', batchId, null);
  permissions.grantPermission('other.example');
  permissions._resetCache();
  breakClaims();

  expect(manifests.disconnect('site.example')).toBe(true);
  expect(permissions.getPermission('site.example')).toBeNull();

  const store = JSON.parse(
    fs.readFileSync(path.join(tempDir, 'swarm-manifest-grants.json'), 'utf-8')
  );
  expect(store.pending).toBeUndefined();
  // Other origins' manifest calls work.
  expect(() => manifests.getRecord('other.example')).not.toThrow();

  // And a restart registers the IPC handlers.
  manifests._resetForTests();
  permissions._resetCache();
  manifests.registerPermissionManifestIpc();
  expect(Object.keys(ipcHandlers).length).toBeGreaterThan(0);
});

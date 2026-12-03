/**
 * freedom://publish's IPC guards (publish-service.js), on the core's
 * handlers: a picked file or folder is published only through a one-time
 * pick token bound to the sender that picked it, a private window
 * publishes nothing, and malformed input is refused before anything is
 * sent. The handlers' calls to the core: publish-service-core.test.js.
 */

const ipcHandlers = {};
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
  dialog: { showOpenDialog: (...args) => mockShowOpenDialog(...args) },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
}));

const mockShowOpenDialog = jest.fn();
const mockPublish = jest.fn(async () => ({ reference: 'ab'.repeat(32), tag_uid: 1 }));
const mockUploadStatus = jest.fn();
const mockWalkDirectory = jest.fn(async () => [{ path: 'index.html', file: '/home/u/site/index.html', size: 5 }]);

jest.mock('../core/swarm-own-calls', () => ({
  swarmOwnCalls: () => ({ publish: mockPublish, uploadStatus: mockUploadStatus }),
  walkDirectory: (...args) => mockWalkDirectory(...args),
  HistoryInsertError: class HistoryInsertError extends Error {},
  ListRefusedError: class ListRefusedError extends Error {},
}));

jest.mock('electron-log', () => ({
  info: jest.fn(),
  error: jest.fn(),
}));

jest.mock('./publish-history', () => ({
  coreOps: {
    addEntry: jest.fn(async () => ({ id: 'test-history-id' })),
    updateEntry: jest.fn(async () => {}),
  },
}));

jest.mock('fs', () => ({
  existsSync: jest.fn(),
  statSync: jest.fn(),
}));

// PRIVATE MODE GUARD coverage: publishing (and therefore publish-history
// writing) is rejected for private-window senders.
jest.mock('../private/private-windows', () => ({
  isPrivateWebContents: (wc) => wc?.isPrivate === true,
}));

const fs = require('fs');
const { registerPublishIpc } = require('./publish-service');

registerPublishIpc();

// A stand-in webContents: the pick tokens are bound to sender.id.
function makeSender(id = 1) {
  const listeners = {};
  return {
    id,
    once: (name, fn) => {
      listeners[name] = fn;
    },
    emit: (name) => listeners[name]?.(),
  };
}

const SENDER = makeSender(1);

async function invokeIpc(channel, ...args) {
  return invokeIpcFrom(SENDER, channel, ...args);
}

async function invokeIpcFrom(sender, channel, ...args) {
  const handler = ipcHandlers[channel];
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler({ sender }, ...args);
}

// Run the native picker (stubbed to choose `chosenPath`) and return its token.
async function pick(kind, chosenPath, sender = SENDER) {
  mockShowOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [chosenPath] });
  const result = await invokeIpcFrom(
    sender,
    kind === 'file' ? 'swarm:pick-file' : 'swarm:pick-directory'
  );
  expect(result.success).toBe(true);
  return result.token;
}

describe('publish-service on the core', () => {
  describe('publish handlers accept only a pick token', () => {
    const publishHistory = require('./publish-history');

    beforeEach(() => {
      fs.existsSync.mockReturnValue(true);
      fs.statSync.mockReturnValue({ size: 5, isDirectory: () => true });
      jest.clearAllMocks();
    });

    const expectNothingPublished = () => {
      expect(publishHistory.coreOps.addEntry).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
      expect(mockWalkDirectory).not.toHaveBeenCalled();
    };

    test.each([
      ['swarm:publish-file', '/home/u/.ssh/id_ed25519'],
      ['swarm:publish-directory', '/home/u/.ssh'],
    ])('%s refuses a raw filesystem path', async (channel, rawPath) => {
      const result = await invokeIpc(channel, rawPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/choose the file or folder again/i);
      expectNothingPublished();
    });

    test.each([['swarm:publish-file'], ['swarm:publish-directory']])(
      '%s refuses a missing token',
      async (channel) => {
        const result = await invokeIpc(channel, undefined);
        expect(result.success).toBe(false);
        expectNothingPublished();
      }
    );

    test('a token publishes once; reusing it is refused', async () => {
      const token = await pick('file', '/home/u/a.txt');
      expect((await invokeIpc('swarm:publish-file', token)).success).toBe(true);
      jest.clearAllMocks();
      const again = await invokeIpc('swarm:publish-file', token);
      expect(again.success).toBe(false);
      expectNothingPublished();
    });

    test('a token from another sender is refused', async () => {
      const token = await pick('file', '/home/u/a.txt', makeSender(2));
      const result = await invokeIpc('swarm:publish-file', token);
      expect(result.success).toBe(false);
      expectNothingPublished();
    });

    test('an expired token is refused', async () => {
      const { TOKEN_TTL_MS } = require('./publish-pick-tokens');
      const realNow = Date.now;
      const start = realNow();
      Date.now = () => start;
      try {
        const token = await pick('directory', '/home/u/site');
        Date.now = () => start + TOKEN_TTL_MS + 1;
        const result = await invokeIpc('swarm:publish-directory', token);
        expect(result.success).toBe(false);
        expectNothingPublished();
      } finally {
        Date.now = realNow;
      }
    });

    test('a file token cannot publish a directory', async () => {
      const token = await pick('file', '/home/u');
      const result = await invokeIpc('swarm:publish-directory', token);
      expect(result.success).toBe(false);
      expectNothingPublished();
    });

    test('tokens die with the webContents that picked', async () => {
      const sender = makeSender(3);
      const token = await pick('file', '/home/u/a.txt', sender);
      sender.emit('destroyed');
      const result = await invokeIpcFrom(sender, 'swarm:publish-file', token);
      expect(result.success).toBe(false);
      expectNothingPublished();
    });
  });

  test('swarm:get-upload-status rejects non-number input, asking the core nothing', async () => {
    const result = await invokeIpc('swarm:get-upload-status', 'abc');
    expect(result.success).toBe(false);
    expect(mockUploadStatus).not.toHaveBeenCalled();
  });

  test('swarm:publish-data refuses no data, asking the core nothing', async () => {
    const result = await invokeIpc('swarm:publish-data', undefined);
    expect(result).toEqual({ success: false, error: 'Data is required' });
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe('private-window publish guard', () => {
  const PRIVATE_EVENT = { sender: { isPrivate: true } };
  const publishHistory = require('./publish-history');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each([
    ['swarm:publish-data', 'hello world'],
    ['swarm:publish-file', '/tmp/some-file.txt'],
    ['swarm:publish-directory', '/tmp/some-dir'],
  ])('%s rejects private senders without touching history or the node', async (channel, arg) => {
    const handler = ipcHandlers[channel];
    const result = await handler(PRIVATE_EVENT, arg);

    expect(result).toEqual({
      success: false,
      error: 'Publishing is unavailable in private windows',
    });
    expect(publishHistory.coreOps.addEntry).not.toHaveBeenCalled();
    expect(publishHistory.coreOps.updateEntry).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

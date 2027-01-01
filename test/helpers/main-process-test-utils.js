/* global jest */

const fs = require('fs');
const os = require('os');
const path = require('path');

function createIpcMainMock() {
  const handlers = new Map();
  const listeners = new Map();

  return {
    handlers,
    listeners,
    handle: jest.fn((channel, handler) => {
      handlers.set(channel, handler);
    }),
    on: jest.fn((channel, listener) => {
      listeners.set(channel, listener);
    }),
    async invoke(channel, ...args) {
      const handler = handlers.get(channel);
      if (!handler) {
        throw new Error(`No IPC handler registered for ${channel}`);
      }

      return handler({}, ...args);
    },
    emit(channel, ...args) {
      const listener = listeners.get(channel);
      if (!listener) {
        throw new Error(`No IPC listener registered for ${channel}`);
      }

      return listener(...args);
    },
  };
}

function createIpcRendererMock(options = {}) {
  const listeners = new Map();

  const ipcRenderer = {
    listeners,
    invoke: jest.fn((channel, ...args) => {
      if (typeof options.invokeImplementation === 'function') {
        return options.invokeImplementation(channel, ...args);
      }

      if (options.invokeResponses && channel in options.invokeResponses) {
        return Promise.resolve(options.invokeResponses[channel]);
      }

      return Promise.resolve(undefined);
    }),
    send: jest.fn(),
    sendSync: jest.fn((channel, ...args) => {
      if (typeof options.sendSyncImplementation === 'function') {
        return options.sendSyncImplementation(channel, ...args);
      }

      if (options.syncResponses && channel in options.syncResponses) {
        return options.syncResponses[channel];
      }

      return undefined;
    }),
    on: jest.fn((channel, handler) => {
      if (!listeners.has(channel)) {
        listeners.set(channel, []);
      }
      listeners.get(channel).push(handler);
      return ipcRenderer;
    }),
    removeListener: jest.fn((channel, handler) => {
      const channelListeners = listeners.get(channel) || [];
      listeners.set(
        channel,
        channelListeners.filter((listener) => listener !== handler)
      );
      return ipcRenderer;
    }),
    emit(channel, ...args) {
      const channelListeners = listeners.get(channel) || [];
      channelListeners.forEach((listener) => listener({}, ...args));
    },
  };

  return ipcRenderer;
}

function createContextBridgeMock() {
  const exposedValues = {};

  return {
    exposedValues,
    executeInMainWorld: jest.fn(),
    exposeInMainWorld: jest.fn((key, value) => {
      exposedValues[key] = value;
    }),
  };
}

function createAppMock(options = {}) {
  const handlers = new Map();
  const appPaths = {
    userData: options.userDataDir ?? os.tmpdir(),
    ...(options.appPaths || {}),
  };

  return {
    handlers,
    isPackaged: options.isPackaged ?? false,
    name: options.name || 'Freedom',
    on: jest.fn((event, handler) => {
      handlers.set(event, handler);
    }),
    emit(event, ...args) {
      const handler = handlers.get(event);
      if (!handler) return undefined;
      return handler(...args);
    },
    getPath: jest.fn((name) => {
      if (appPaths[name]) {
        return appPaths[name];
      }

      return path.join(os.tmpdir(), name);
    }),
    setPath: jest.fn((name, value) => {
      appPaths[name] = value;
    }),
    setName: jest.fn(function setName(name) {
      this.name = name;
    }),
    showAboutPanel: jest.fn(),
  };
}

function createTempUserDataDir(prefix = 'freedom-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempUserDataDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function loadMainModule(modulePath, options = {}) {
  jest.resetModules();

  const ipcMain = options.ipcMain || createIpcMainMock();
  const ipcRenderer = options.ipcRenderer || createIpcRendererMock();
  const contextBridge = options.contextBridge || createContextBridgeMock();
  const app = options.app || createAppMock(options);
  const nativeTheme = options.nativeTheme || { themeSource: 'system' };
  const BrowserWindow = options.BrowserWindow || {
    getAllWindows: jest.fn(() => options.windows ?? []),
  };
  const webContentsMock = options.webContents || {
    getAllWebContents: jest.fn(() => options.webContentsList ?? []),
  };
  const dialog = options.dialog || {
    showErrorBox: jest.fn(),
    showSaveDialog: jest.fn(),
  };
  const clipboard = options.clipboard || {
    writeText: jest.fn(),
    writeImage: jest.fn(),
  };
  const nativeImage = options.nativeImage || {
    createFromBuffer: jest.fn(() => ({
      isEmpty: () => false,
    })),
  };

  jest.doMock('electron', () => ({
    app,
    ipcMain,
    ipcRenderer,
    nativeTheme,
    BrowserWindow,
    webContents: webContentsMock,
    contextBridge,
    dialog,
    clipboard,
    nativeImage,
    ...(options.electronOverrides || {}),
  }));

  if (options.extraMocks) {
    for (const [request, mockFactory] of Object.entries(options.extraMocks)) {
      jest.doMock(request, mockFactory);
    }
  }

  // Main holds the identity core's built-in chains and tokens once the core
  // has started (networks/core-builtins.js; freedom-core #784), and so does
  // every module loaded here, unless `coreBuiltins: false` leaves them
  // unread. A test that mocks that module keeps its mock.
  if (options.coreBuiltins !== false) {
    const builtins = require(path.join(__dirname, '..', '..', 'src', 'main', 'networks', 'core-builtins'));
    builtins.adopt?.(require('./core-builtins').CORE_BUILTINS);
  }

  const mod = require(modulePath);

  return {
    mod,
    app,
    ipcMain,
    ipcRenderer,
    nativeTheme,
    BrowserWindow,
    webContents: webContentsMock,
    contextBridge,
    dialog,
    clipboard,
    nativeImage,
  };
}

module.exports = {
  createAppMock,
  createContextBridgeMock,
  createIpcMainMock,
  createIpcRendererMock,
  createTempUserDataDir,
  removeTempUserDataDir,
  loadMainModule,
};

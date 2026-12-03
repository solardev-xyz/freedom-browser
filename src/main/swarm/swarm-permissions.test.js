const path = require('path');
const fs = require('fs');
const os = require('os');

// Mock electron with IPC capture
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

jest.mock('electron-log', () => ({
  info: jest.fn(),
  error: jest.fn(),
}));

// The describe-storage-batch handler loads storage-service on use.
const mockDescribeAddBatch = jest.fn();
jest.mock('./storage-service', () => ({
  describeAddBatch: (...args) => mockDescribeAddBatch(...args),
}));

const { app } = require('electron');

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-perms-test-'));
  app.getPath.mockReturnValue(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Must require after mocks are set up
const {
  getPermission,
  grantPermission,
  revokePermission,
  getAllPermissions,
  updateLastUsed,
  getAutoApprove,
  setAutoApprove,
  grantMessaging,
  revokeMessaging,
  hasMessagingGrant,
  grantStorage,
  revokeStorage,
  hasStorageGrant,
  recordStorageBatch,
  removeStorageBatch,
  findStorageBatchOrigin,
  getStorageBatches,
  onRevoke,
  registerSwarmPermissionsIpc,
  _resetCache,
} = require('./swarm-permissions');

beforeEach(() => {
  _resetCache();
});

describe('swarm-permissions', () => {
  describe('CRUD', () => {
    test('getPermission returns null for unknown origin', () => {
      expect(getPermission('unknown.eth')).toBeNull();
    });

    test('grantPermission creates entry with correct schema', () => {
      const perm = grantPermission('myapp.eth');
      expect(perm).toEqual({
        origin: 'myapp.eth',
        connectedAt: expect.any(Number),
        lastUsed: expect.any(Number),
        autoApprove: { publish: false, feeds: false, signing: false, messaging: false, storage: false },
      });
    });

    test('supports signing auto-approve separately from feeds', () => {
      grantPermission('myapp.eth');

      expect(getAutoApprove('myapp.eth', 'feeds')).toBe(false);
      expect(getAutoApprove('myapp.eth', 'signing')).toBe(false);

      expect(setAutoApprove('myapp.eth', 'signing', true)).toBe(true);
      expect(getAutoApprove('myapp.eth', 'feeds')).toBe(false);
      expect(getAutoApprove('myapp.eth', 'signing')).toBe(true);
    });

    test('messaging grant requires connection and persists on the entry', () => {
      expect(grantMessaging('myapp.eth')).toBe(false);
      expect(hasMessagingGrant('myapp.eth')).toBe(false);

      grantPermission('myapp.eth');
      expect(hasMessagingGrant('myapp.eth')).toBe(false);

      expect(grantMessaging('myapp.eth')).toBe(true);
      expect(hasMessagingGrant('myapp.eth')).toBe(true);
      expect(getPermission('myapp.eth').messaging.grantedAt).toEqual(expect.any(Number));

      revokePermission('myapp.eth');
      expect(hasMessagingGrant('myapp.eth')).toBe(false);
    });

    test('storage grant requires connection; batches are recorded and kept across a revoke', () => {
      expect(grantStorage('shop.example')).toBe(false);
      grantPermission('shop.example');
      expect(recordStorageBatch('shop.example', 'ab'.repeat(32), null)).toBe(false);

      expect(grantStorage('shop.example')).toBe(true);
      expect(hasStorageGrant('shop.example')).toBe(true);
      expect(recordStorageBatch('shop.example', 'ab'.repeat(32), 'wss://r.example/chunks/stream')).toBe(true);
      expect(recordStorageBatch('shop.example', 'cd'.repeat(32), null)).toBe(true);
      expect(getStorageBatches('shop.example').map((b) => [b.batchId, b.relay])).toEqual([
        ['ab'.repeat(32), 'wss://r.example/chunks/stream'],
        ['cd'.repeat(32), null],
      ]);
      // Re-granting keeps the record.
      expect(grantStorage('shop.example')).toBe(true);
      expect(getStorageBatches('shop.example')).toHaveLength(2);

      const listener = jest.fn();
      onRevoke(listener);
      setAutoApprove('shop.example', 'storage', true);
      expect(revokeStorage('shop.example')).toBe(true);
      expect(listener).toHaveBeenCalledWith('shop.example', { scope: 'storage' });
      expect(hasStorageGrant('shop.example')).toBe(false);
      expect(getAutoApprove('shop.example', 'storage')).toBe(false);
      // Not granted: nothing new is recorded, and a second revoke is a no-op.
      expect(recordStorageBatch('shop.example', 'ef'.repeat(32), null)).toBe(false);
      expect(revokeStorage('shop.example')).toBe(false);
      expect(getPermission('shop.example')).not.toBeNull();
      // The record survives, so a re-grant can't reset the per-origin limit.
      expect(grantStorage('shop.example')).toBe(true);
      expect(getStorageBatches('shop.example').map((b) => b.batchId)).toEqual([
        'ab'.repeat(32),
        'cd'.repeat(32),
      ]);
      onRevoke(null);
    });

    test('a batch is found by the origin that added it, a revoked one too, and can be dropped', () => {
      const id = '12'.repeat(32);
      grantPermission('a.example');
      grantPermission('b.example');
      grantStorage('a.example');
      expect(findStorageBatchOrigin(id)).toBeNull();
      expect(recordStorageBatch('a.example', id, null)).toBe(true);
      expect(findStorageBatchOrigin(id)).toBe('a.example');
      revokeStorage('a.example');
      expect(findStorageBatchOrigin(id)).toBe('a.example');
      expect(removeStorageBatch('b.example', id)).toBe(false);
      expect(removeStorageBatch('a.example', id)).toBe(true);
      expect(findStorageBatchOrigin(id)).toBeNull();
    });

    // R2-F1: a disconnect dropped the claim, so the origin's own batch was
    // then refused as batch_in_use (it's on the node, claimed by no one).
    test.each(['user', 'manifest'])(
      'a disconnect (%s) keeps the batch claims; a reconnect brings them back',
      (source) => {
        const id = '34'.repeat(32);
        const other = '56'.repeat(32);
        grantPermission('a.example');
        grantPermission('b.example');
        grantStorage('a.example');
        recordStorageBatch('a.example', id, 'wss://r.example/chunks/stream');
        recordStorageBatch('a.example', other, null);

        expect(revokePermission('a.example', { source })).toBe(true);
        expect(getPermission('a.example')).toBeNull();
        expect(getAllPermissions().map((p) => p.origin)).toEqual(['b.example']);
        // Still claimed: no other site may re-bind it.
        expect(findStorageBatchOrigin(id)).toBe('a.example');

        // Survives a restart (the claims are on disk).
        _resetCache();
        expect(findStorageBatchOrigin(id)).toBe('a.example');

        grantPermission('a.example');
        // Back, without the storage grant (as a storage revoke leaves them).
        expect(hasStorageGrant('a.example')).toBe(false);
        expect(findStorageBatchOrigin(id)).toBe('a.example');
        grantStorage('a.example');
        expect(getStorageBatches('a.example').map((b) => [b.batchId, b.relay])).toEqual([
          [id, 'wss://r.example/chunks/stream'],
          [other, null],
        ]);
        // Parked copy is gone: a later disconnect of b doesn't resurrect it.
        _resetCache();
        expect(fs.existsSync(path.join(tmpDir, 'swarm-storage-claims.json'))).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'swarm-storage-claims.json'), 'utf-8'))).toEqual({});
      }
    );

    test('a disconnected origin\'s claim can still be dropped (a refused add in flight)', () => {
      const id = '78'.repeat(32);
      grantPermission('a.example');
      grantStorage('a.example');
      recordStorageBatch('a.example', id, null);
      revokePermission('a.example');
      expect(removeStorageBatch('b.example', id)).toBe(false);
      expect(removeStorageBatch('a.example', id)).toBe(true);
      expect(findStorageBatchOrigin(id)).toBeNull();
      grantPermission('a.example');
      expect(getPermission('a.example').storage).toBeUndefined();
    });

    // R4-M1: a corrupt claims file read as {} and was cached, so the next
    // disconnect wrote back only its own claims, dropping every other
    // disconnected origin's. R5-F1: refusing to write made the disconnect
    // throw, which wedged the permission-manifest journal.
    const claimsPath = () => path.join(tmpDir, 'swarm-storage-claims.json');
    const asideFiles = () =>
      fs.readdirSync(tmpDir).filter((f) => f.startsWith('swarm-storage-claims.json.corrupt-'));

    test.each([
      ['truncated', (good) => good.slice(0, Math.floor(good.length / 2))],
      ['not an object', () => '[]'],
    ])('an unparsable (%s) claims file is moved aside, not overwritten', (_label, corruptOf) => {
      const parked = '11'.repeat(32);
      const id = '22'.repeat(32);
      grantPermission('a.example');
      grantStorage('a.example');
      recordStorageBatch('a.example', parked, null);
      revokePermission('a.example');

      const corrupt = corruptOf(fs.readFileSync(claimsPath(), 'utf-8'));
      fs.writeFileSync(claimsPath(), corrupt);
      _resetCache();
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        grantPermission('b.example');
        grantStorage('b.example');
        recordStorageBatch('b.example', id, null);
        // Reads as no claims (fails closed: the node's /stamps answers).
        expect(findStorageBatchOrigin(parked)).toBeNull();
        // The bytes are kept, aside.
        expect(asideFiles()).toHaveLength(1);
        expect(fs.readFileSync(path.join(tmpDir, asideFiles()[0]), 'utf-8')).toBe(corrupt);
        // Parking works again: b disconnects and keeps its claim.
        expect(revokePermission('b.example')).toBe(true);
        expect(getPermission('b.example')).toBeNull();
        expect(findStorageBatchOrigin(id)).toBe('b.example');
        expect(JSON.parse(fs.readFileSync(claimsPath(), 'utf-8'))).toEqual({
          'b.example': { batches: { [id]: expect.any(Object) } },
        });
        expect(fs.readFileSync(path.join(tmpDir, asideFiles()[0]), 'utf-8')).toBe(corrupt);
      } finally {
        errorSpy.mockRestore();
      }
    });

    test('an unreadable claims file is left alone; a disconnect still succeeds', () => {
      const parked = '11'.repeat(32);
      const id = '22'.repeat(32);
      grantPermission('a.example');
      grantStorage('a.example');
      recordStorageBatch('a.example', parked, null);
      revokePermission('a.example');
      const good = fs.readFileSync(claimsPath(), 'utf-8');
      _resetCache();

      const realRead = fs.readFileSync;
      const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
        if (file === claimsPath()) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return realRead(file, ...rest);
      });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        grantPermission('b.example');
        grantStorage('b.example');
        recordStorageBatch('b.example', id, null);
        expect(findStorageBatchOrigin(parked)).toBeNull();
        // The disconnect goes ahead; b's claim is dropped (fail closed).
        expect(revokePermission('b.example')).toBe(true);
        expect(getPermission('b.example')).toBeNull();
        expect(findStorageBatchOrigin(id)).toBeNull();
        // A disconnected origin's in-flight refusal can't rewrite it either.
        expect(removeStorageBatch('a.example', parked)).toBe(false);
        expect(realRead(claimsPath(), 'utf-8')).toBe(good);
        expect(asideFiles()).toHaveLength(0);
      } finally {
        readSpy.mockRestore();
        errorSpy.mockRestore();
      }
      // Not cached: once the file is readable again, the claims are back.
      expect(findStorageBatchOrigin(parked)).toBe('a.example');
    });

    test('a failed claims write does not stop the disconnect', () => {
      const id = '33'.repeat(32);
      grantPermission('b.example');
      grantStorage('b.example');
      recordStorageBatch('b.example', id, null);
      const realWrite = fs.writeFileSync;
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
        if (String(file).startsWith(claimsPath())) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        return realWrite(file, ...rest);
      });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(revokePermission('b.example')).toBe(true);
        expect(getPermission('b.example')).toBeNull();
      } finally {
        writeSpy.mockRestore();
        errorSpy.mockRestore();
      }
      _resetCache();
      expect(getPermission('b.example')).toBeNull();
    });

    test('re-granting a connected origin keeps its batch claims', () => {
      const id = '9a'.repeat(32);
      grantPermission('a.example');
      grantStorage('a.example');
      recordStorageBatch('a.example', id, null);
      grantPermission('a.example');
      expect(findStorageBatchOrigin(id)).toBe('a.example');
      expect(getStorageBatches('a.example').map((b) => b.batchId)).toEqual([id]);
    });

    test('revocation notifies the registered revoke listener', () => {
      const listener = jest.fn();
      const secondListener = jest.fn();
      onRevoke(listener);
      onRevoke(secondListener);
      grantPermission('myapp.eth');

      revokePermission('myapp.eth');
      expect(listener).toHaveBeenCalledWith('myapp.eth', { scope: 'connection' });
      expect(secondListener).toHaveBeenCalledWith('myapp.eth', { scope: 'connection' });

      listener.mockClear();
      revokePermission('myapp.eth');
      expect(listener).not.toHaveBeenCalled();
      onRevoke(null);
    });

    test('messaging revocation cancels live resources without dropping the base grant', () => {
      const listener = jest.fn();
      onRevoke(listener);
      grantPermission('myapp.eth');
      grantMessaging('myapp.eth');

      expect(revokeMessaging('myapp.eth')).toBe(true);
      expect(listener).toHaveBeenCalledWith('myapp.eth', { scope: 'messaging' });
      expect(getPermission('myapp.eth')).not.toBeNull();
      expect(hasMessagingGrant('myapp.eth')).toBe(false);
      onRevoke(null);
    });

    test('supports messaging auto-approve as a distinct type', () => {
      grantPermission('myapp.eth');
      expect(getAutoApprove('myapp.eth', 'messaging')).toBe(false);
      expect(setAutoApprove('myapp.eth', 'messaging', true)).toBe(true);
      expect(getAutoApprove('myapp.eth', 'messaging')).toBe(true);
      expect(getAutoApprove('myapp.eth', 'publish')).toBe(false);
    });

    test('getPermission returns entry after grant', () => {
      grantPermission('myapp.eth');
      const perm = getPermission('myapp.eth');
      expect(perm).not.toBeNull();
      expect(perm.origin).toBe('myapp.eth');
    });

    test('grantPermission normalizes origin', () => {
      grantPermission('bzz://ABC123/path');
      expect(getPermission('bzz://ABC123')).not.toBeNull();
      expect(getPermission('bzz://ABC123')?.origin).toBe('bzz://ABC123');
    });

    test('revokePermission removes entry', () => {
      grantPermission('myapp.eth');
      expect(revokePermission('myapp.eth')).toBe(true);
      expect(getPermission('myapp.eth')).toBeNull();
    });

    test('revokePermission returns false for unknown origin', () => {
      expect(revokePermission('unknown.eth')).toBe(false);
    });

    test('getAllPermissions returns sorted by lastUsed desc', () => {
      const realDateNow = Date.now;
      let mockTime = 1000;
      Date.now = () => mockTime;
      try {
        grantPermission('first.eth');
        mockTime = 2000;
        grantPermission('second.eth');
        const sorted = getAllPermissions();
        expect(sorted).toHaveLength(2);
        expect(sorted[0].origin).toBe('second.eth');
        expect(sorted[1].origin).toBe('first.eth');
      } finally {
        Date.now = realDateNow;
      }
    });

    test('updateLastUsed updates timestamp', () => {
      grantPermission('myapp.eth');
      const original = getPermission('myapp.eth').lastUsed;
      // Small delay to ensure different timestamp
      const result = updateLastUsed('myapp.eth');
      expect(result).toBe(true);
      expect(getPermission('myapp.eth').lastUsed).toBeGreaterThanOrEqual(original);
    });

    test('updateLastUsed returns false for unknown origin', () => {
      expect(updateLastUsed('unknown.eth')).toBe(false);
    });
  });

  describe('persistence', () => {
    test('data survives cache reset', () => {
      grantPermission('myapp.eth');
      _resetCache();
      const perm = getPermission('myapp.eth');
      expect(perm).not.toBeNull();
      expect(perm.origin).toBe('myapp.eth');
    });

    test('writes to disk', () => {
      grantPermission('myapp.eth');
      const filePath = path.join(tmpDir, 'swarm-permissions.json');
      expect(fs.existsSync(filePath)).toBe(true);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(data['myapp.eth']).toBeDefined();
    });
  });

  describe('IPC handlers', () => {
    beforeAll(() => {
      registerSwarmPermissionsIpc();
    });

    test('registers all 5 channels', () => {
      expect(ipcHandlers['swarm:get-permission']).toBeDefined();
      expect(ipcHandlers['swarm:grant-permission']).toBeDefined();
      expect(ipcHandlers['swarm:revoke-permission']).toBeDefined();
      expect(ipcHandlers['swarm:get-all-permissions']).toBeDefined();
      expect(ipcHandlers['swarm:update-last-used']).toBeDefined();
    });

    // R1-F2: describing a batch says whether the node wallet owns it, which
    // the storage grant gates; main refuses it to an origin without one.
    test('describe-storage-batch needs the storage grant and passes the origin and claim lookup', async () => {
      _resetCache();
      mockDescribeAddBatch.mockReset().mockResolvedValue({ ok: true, value: { batchId: 'x' } });
      grantPermission('store.example');
      const params = { batchId: 'ab'.repeat(32) };
      const refused = await ipcHandlers['swarm:describe-storage-batch']({}, 'store.example', params);
      expect(refused).toMatchObject({ ok: false, code: 4100, reason: 'storage_not_granted' });
      expect(await ipcHandlers['swarm:describe-storage-batch']({}, undefined, params)).toMatchObject({
        ok: false,
        reason: 'storage_not_granted',
      });
      expect(mockDescribeAddBatch).not.toHaveBeenCalled();

      grantStorage('store.example');
      const described = await ipcHandlers['swarm:describe-storage-batch']({}, 'store.example', params);
      expect(described).toEqual({ ok: true, value: { batchId: 'x' } });
      expect(mockDescribeAddBatch).toHaveBeenCalledWith(params, {
        origin: 'store.example',
        claimedBy: findStorageBatchOrigin,
      });
    });

    test('get-permission handler works', () => {
      _resetCache();
      grantPermission('ipc-test.eth');
      const result = ipcHandlers['swarm:get-permission']({}, 'ipc-test.eth');
      expect(result).not.toBeNull();
      expect(result.origin).toBe('ipc-test.eth');
    });
  });
});

describe('swarm:describe-shared-secrets-request', () => {
  const { SigningKey } = require('ethers');
  const PEER = SigningKey.computePublicKey(`0x${'22'.repeat(32)}`, true);

  beforeAll(() => {
    registerSwarmPermissionsIpc();
  });

  const describeRequest = (params) => ipcHandlers['swarm:describe-shared-secrets-request']({}, params);

  test('a request main would run is valid, in canonical form', () => {
    expect(describeRequest({ publicKeys: [PEER.slice(2).toUpperCase()] }))
      .toEqual({ valid: true, publicKeys: [PEER] });
  });

  test.each([
    [{ publicKeys: 'x' }, 'invalid_public_key', {}],
    [{ publicKeys: [] }, 'invalid_public_key', {}],
    [{ publicKeys: new Array(1000).fill(PEER) }, 'payload_too_large', { limit: 256, actual: 1000 }],
    [{ publicKeys: [`02${'ff'.repeat(32)}`] }, 'invalid_public_key', { index: 0 }],
  ])('a request main would refuse is not valid (%#)', (params, reason, data) => {
    expect(describeRequest(params)).toMatchObject({ valid: false, reason, data });
  });
});


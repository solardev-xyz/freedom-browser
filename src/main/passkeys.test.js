const fs = require('fs');
const { EventEmitter } = require('events');
const IPC = require('../shared/ipc-channels');
const { loadMainModule } = require('../../test/helpers/main-process-test-utils');
const {
  PASSKEYS_ENTITLEMENTS,
  PASSKEYS_ENTITLEMENTS_PATH,
  parsePlistDict,
} = require('../../scripts/check-mac-entitlements');

let nextId = 1;

function makeContents(extra = {}) {
  const contents = new EventEmitter();
  contents.id = nextId++;
  contents.destroyed = false;
  contents.isDestroyed = () => contents.destroyed;
  contents.send = jest.fn();
  contents.destroy = () => {
    contents.destroyed = true;
    contents.emit('destroyed');
  };
  return Object.assign(contents, extra);
}

const ACCOUNTS = [
  { credentialId: 'cred-alice', name: 'alice@example.test', displayName: 'Alice' },
  { credentialId: 'cred-bob', name: 'bob@example.test', displayName: 'Bob' },
];

describe('passkeys', () => {
  const originalPlatform = process.platform;
  const originalResourcesPath = process.resourcesPath;
  let ctx;
  let fromFrame;
  let host;
  let guest;
  let frame;
  let classify;

  const load = ({ app = {} } = {}) => {
    fromFrame = jest.fn(() => guest);
    ctx = loadMainModule(require.resolve('./passkeys'), {
      app: { isPackaged: true, configureWebAuthn: jest.fn(), ...app },
      webContents: { fromFrame, getAllWebContents: jest.fn(() => []) },
      extraMocks: {
        [require.resolve('./private/private-windows')]: () => ({
          classifyWebContents: (contents) => classify(contents),
        }),
      },
    });
    ctx.mod.registerPasskeysIpc();
    return ctx;
  };

  const ask = (details = {}, { privatePartition = null } = {}) => {
    const callback = jest.fn();
    ctx.mod.handleSelectWebauthnAccount(
      { relyingPartyId: 'webauthn.example.test', accounts: ACCOUNTS, frame, ...details },
      callback,
      { privatePartition }
    );
    return callback;
  };

  const lastRequest = (to = host) => {
    const calls = to.send.mock.calls.filter(
      ([channel]) => channel === IPC.PASSKEYS_CHOOSER_REQUEST
    );
    return calls.length ? calls[calls.length - 1][1] : null;
  };
  const cancels = (to = host) =>
    to.send.mock.calls
      .filter(([channel]) => channel === IPC.PASSKEYS_CHOOSER_CANCEL)
      .map(([, p]) => p);

  const respond = (response, sender = host) =>
    ctx.ipcMain.handlers.get(IPC.PASSKEYS_CHOOSER_RESPONSE)({ sender }, response);

  const setPlatform = (value) => Object.defineProperty(process, 'platform', { value });

  beforeEach(() => {
    host = makeContents();
    guest = makeContents({ hostWebContents: host });
    frame = { detached: false, isDestroyed: () => false, processId: 4, routingId: 9 };
    classify = jest.fn(() => 'public');
    load();
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    process.resourcesPath = originalResourcesPath;
    jest.restoreAllMocks();
  });

  describe('configureTouchIdPasskeys', () => {
    const withProfile = (present) => {
      process.resourcesPath = '/Applications/Freedom.app/Contents/Resources';
      jest
        .spyOn(fs, 'existsSync')
        .mockImplementation(
          (p) => present && p === '/Applications/Freedom.app/Contents/embedded.provisionprofile'
        );
    };

    test('a packaged macOS build that embeds the profile turns Touch ID on', () => {
      setPlatform('darwin');
      withProfile(true);
      expect(ctx.mod.configureTouchIdPasskeys()).toBe(true);
      expect(ctx.app.configureWebAuthn).toHaveBeenCalledWith({
        touchID: {
          keychainAccessGroup: '46XPHRBLH5.baby.freedom.browser.webauthn',
          promptReason: 'sign in to $1',
        },
      });
      expect(ctx.mod.isTouchIdPasskeysEnabled()).toBe(true);
    });

    test('platform passkeys stay off', () => {
      setPlatform('darwin');
      withProfile(true);
      ctx.mod.configureTouchIdPasskeys();
      expect(ctx.app.configureWebAuthn.mock.calls[0][0]).not.toHaveProperty('platformPasskeys');
    });

    test('without the embedded profile the entitlement is not there, so it stays off', () => {
      setPlatform('darwin');
      withProfile(false);
      expect(ctx.mod.configureTouchIdPasskeys()).toBe(false);
      expect(ctx.app.configureWebAuthn).not.toHaveBeenCalled();
      expect(ctx.mod.isTouchIdPasskeysEnabled()).toBe(false);
    });

    test.each(['linux', 'win32'])('%s never configures it', (platform) => {
      setPlatform(platform);
      withProfile(true);
      expect(ctx.mod.configureTouchIdPasskeys()).toBe(false);
      expect(ctx.app.configureWebAuthn).not.toHaveBeenCalled();
    });

    test('an unpackaged run never configures it', () => {
      load({ app: { isPackaged: false } });
      setPlatform('darwin');
      withProfile(true);
      expect(ctx.mod.configureTouchIdPasskeys()).toBe(false);
      expect(ctx.app.configureWebAuthn).not.toHaveBeenCalled();
    });

    test('a failing configureWebAuthn leaves it off instead of throwing', () => {
      load({
        app: {
          configureWebAuthn: jest.fn(() => {
            throw new Error('entitlement missing');
          }),
        },
      });
      setPlatform('darwin');
      withProfile(true);
      expect(ctx.mod.configureTouchIdPasskeys()).toBe(false);
      expect(ctx.mod.isTouchIdPasskeysEnabled()).toBe(false);
    });

    test('the keychain group is the one the passkeys entitlements grant', () => {
      const plist = parsePlistDict(fs.readFileSync(PASSKEYS_ENTITLEMENTS_PATH, 'utf8'));
      expect(plist['keychain-access-groups']).toEqual([ctx.mod.KEYCHAIN_ACCESS_GROUP]);
      expect(PASSKEYS_ENTITLEMENTS['keychain-access-groups']).toEqual([
        ctx.mod.KEYCHAIN_ACCESS_GROUP,
      ]);
    });
  });

  describe('select-webauthn-account', () => {
    test('is installed on the session it is given', () => {
      const session = new EventEmitter();
      ctx.mod.installPasskeyAccountChooser(session);
      const callback = jest.fn();
      session.emit(
        'select-webauthn-account',
        {},
        { relyingPartyId: 'a.test', accounts: [ACCOUNTS[0]], frame },
        callback
      );
      expect(callback).toHaveBeenCalledWith('cred-alice');
    });

    test('one account is answered directly, with no chooser', () => {
      const callback = ask({ accounts: [ACCOUNTS[1]] });
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith('cred-bob');
      expect(lastRequest()).toBeNull();
    });

    test.each([
      ['no frame', { frame: null }],
      ['a detached frame', { frame: { detached: true } }],
      ['a destroyed frame', { frame: { isDestroyed: () => true } }],
      ['no accounts', { accounts: [] }],
      ['accounts without ids', { accounts: [{ name: 'x' }, { credentialId: '' }] }],
    ])('%s cancels', (_label, details) => {
      const callback = ask(details);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
    });

    // A private window signs in like any other: an assertion writes nothing
    // to the keychain (only create() would orphan a Touch ID passkey, and the
    // webview preload refuses that). A security key holding several accounts
    // for the site gets the chooser there too.
    test('a private window answers one account directly', () => {
      classify = jest.fn(() => 'private');
      const callback = ask({ accounts: [ACCOUNTS[0]] }, { privatePartition: 'private-1' });
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith('cred-alice');
      expect(lastRequest()).toBeNull();
    });

    test('a private window offers several accounts in its own chooser', () => {
      classify = jest.fn(() => 'private');
      const session = new EventEmitter();
      ctx.mod.installPasskeyAccountChooser(session, { privatePartition: 'private-1' });
      const viaSession = jest.fn();
      session.emit(
        'select-webauthn-account',
        {},
        { relyingPartyId: 'key.example.test', accounts: ACCOUNTS, frame },
        viaSession
      );
      expect(viaSession).not.toHaveBeenCalled();
      const request = lastRequest();
      expect(request).toMatchObject({ relyingPartyId: 'key.example.test', guestId: guest.id });
      expect(request.accounts.map((a) => a.credentialId)).toEqual(['cred-alice', 'cred-bob']);
      expect(respond({ id: request.id, credentialId: 'cred-bob' })).toBe(true);
      expect(viaSession).toHaveBeenCalledTimes(1);
      expect(viaSession).toHaveBeenCalledWith('cred-bob');
    });

    // A private session's listener answers only tabs it can place in a
    // private window; a public or unplaceable tab is refused (fails closed).
    test.each([
      ['public', 1],
      ['public', 2],
      ['unknown', 1],
      ['unknown', 2],
    ])('a private session refuses a %s tab with %i account(s)', (kind, count) => {
      classify = jest.fn(() => kind);
      const callback = ask(
        { accounts: ACCOUNTS.slice(0, count) },
        { privatePartition: 'private-1' }
      );
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
      expect(lastRequest()).toBeNull();
    });

    // A private or Tor window's tab that reached the default session's
    // listener is still refused, by the window it sits in.
    test.each([[1], [2]])(
      'a tab in a private or Tor window cancels with %i account(s), no chooser',
      (count) => {
        classify = jest.fn((contents) => (contents === guest ? 'private' : 'public'));
        const callback = ask({ accounts: ACCOUNTS.slice(0, count) });
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith();
        expect(lastRequest()).toBeNull();
      }
    );

    // Fails closed like isPrivateSender: a tab main cannot place in a known
    // public window (destroyed host, no window found, lookup throws) is
    // refused, and so is a frame with no webContents at all.
    test.each([[1], [2]])(
      'a tab whose window cannot be classified cancels with %i account(s)',
      (count) => {
        classify = jest.fn((contents) => (contents === guest ? 'unknown' : 'public'));
        const callback = ask({ accounts: ACCOUNTS.slice(0, count) });
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith();
        expect(lastRequest()).toBeNull();
      }
    );

    test('a frame with no webContents cancels, even with one account', () => {
      classify = jest.fn((contents) => (contents ? 'public' : 'unknown'));
      guest = null;
      const callback = ask({ accounts: [ACCOUNTS[0]] });
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
      expect(classify).toHaveBeenCalledWith(null);
    });

    test('a frame outside a tab has no chrome to ask in, so it cancels', () => {
      guest = makeContents();
      const callback = ask();
      expect(callback).toHaveBeenCalledWith();
    });

    test('several accounts are sent to the window hosting the tab', () => {
      const callback = ask();
      expect(callback).not.toHaveBeenCalled();
      expect(fromFrame).toHaveBeenCalledWith(frame);
      expect(lastRequest()).toEqual({
        id: expect.any(Number),
        relyingPartyId: 'webauthn.example.test',
        guestId: guest.id,
        accounts: [
          { credentialId: 'cred-alice', name: 'alice@example.test', displayName: 'Alice' },
          { credentialId: 'cred-bob', name: 'bob@example.test', displayName: 'Bob' },
        ],
      });
    });

    test('labels are trimmed to what the chooser shows, and duplicates dropped', () => {
      ask({
        accounts: [
          { credentialId: 'a', name: 'x'.repeat(1000), userHandle: 'secret' },
          { credentialId: 'a', name: 'dup' },
          { credentialId: 'b', displayName: 42 },
        ],
      });
      const { accounts } = lastRequest();
      expect(accounts).toEqual([
        { credentialId: 'a', name: 'x'.repeat(256), displayName: null },
        { credentialId: 'b', name: null, displayName: null },
      ]);
    });
  });

  describe('answering the chooser', () => {
    test('choosing an offered passkey answers with it, once', async () => {
      const callback = ask();
      const { id } = lastRequest();
      expect(await respond({ id, credentialId: 'cred-bob' })).toBe(true);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith('cred-bob');
      // A second answer for the same id is stale.
      expect(await respond({ id, credentialId: 'cred-alice' })).toBe(false);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    test('cancel answers with nothing', async () => {
      const callback = ask();
      const { id } = lastRequest();
      expect(await respond({ id, credentialId: null })).toBe(true);
      expect(callback).toHaveBeenCalledWith();
    });

    test('only the window it was sent to may answer', async () => {
      const callback = ask();
      const { id } = lastRequest();
      expect(await respond({ id, credentialId: 'cred-alice' }, makeContents())).toBe(false);
      expect(await respond({ id, credentialId: 'cred-alice' }, guest)).toBe(false);
      expect(callback).not.toHaveBeenCalled();
      expect(await respond({ id, credentialId: 'cred-alice' })).toBe(true);
      expect(callback).toHaveBeenCalledWith('cred-alice');
    });

    test('unknown or malformed ids are ignored', async () => {
      const callback = ask();
      const { id } = lastRequest();
      expect(await respond({ id: id + 1, credentialId: 'cred-alice' })).toBe(false);
      expect(await respond({ id: String(id), credentialId: 'cred-alice' })).toBe(false);
      expect(await respond(null)).toBe(false);
      expect(callback).not.toHaveBeenCalled();
    });

    test('an answer naming a passkey that was not offered cancels', async () => {
      const callback = ask();
      const { id } = lastRequest();
      expect(await respond({ id, credentialId: 'cred-mallory' })).toBe(false);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
    });
  });

  describe('withdrawing the chooser', () => {
    test.each([
      ['the tab navigates', () => guest.emit('did-navigate')],
      ['the tab closes', () => guest.destroy()],
      ['the tab crashes', () => guest.emit('render-process-gone')],
    ])('%s: cancelled once, and the chrome told to drop it', (_label, trigger) => {
      const callback = ask();
      const { id } = lastRequest();
      trigger();
      trigger();
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
      expect(cancels()).toEqual([{ id }]);
    });

    test.each([
      [
        'the asking subframe navigates',
        () => guest.emit('did-frame-navigate', {}, 'https://x.test/', 200, 'OK', false, 4, 9),
      ],
      [
        'the asking subframe is replaced by a cross-process navigation',
        () => {
          frame.detached = true;
          guest.emit('did-frame-navigate', {}, 'https://x.test/', 200, 'OK', false, 7, 3);
        },
      ],
      [
        'the asking subframe is removed from the page',
        () => {
          frame.detached = true;
          jest.advanceTimersByTime(1000);
        },
      ],
    ])('%s: cancelled once, and the chrome told to drop it', (_label, trigger) => {
      jest.useFakeTimers();
      try {
        const callback = ask();
        const { id } = lastRequest();
        trigger();
        trigger();
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith();
        expect(cancels()).toEqual([{ id }]);
      } finally {
        jest.useRealTimers();
      }
    });

    test("another frame's navigation leaves it open", async () => {
      jest.useFakeTimers();
      try {
        const callback = ask();
        const { id } = lastRequest();
        guest.emit('did-frame-navigate', {}, 'https://x.test/', 200, 'OK', false, 4, 10);
        guest.emit('did-frame-navigate', {}, 'https://x.test/', 200, 'OK', true, 4, 9);
        jest.advanceTimersByTime(5000);
        expect(callback).not.toHaveBeenCalled();
        expect(cancels()).toEqual([]);
        expect(await respond({ id, credentialId: 'cred-bob' })).toBe(true);
        expect(callback).toHaveBeenCalledWith('cred-bob');
      } finally {
        jest.useRealTimers();
      }
    });

    test('a pick for a frame that went away between checks cancels', async () => {
      const callback = ask();
      const { id } = lastRequest();
      frame.detached = true;
      expect(await respond({ id, credentialId: 'cred-alice' })).toBe(false);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
    });

    test('the window closing cancels it once', async () => {
      const callback = ask();
      const { id } = lastRequest();
      host.destroy();
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
      expect(await respond({ id, credentialId: 'cred-alice' })).toBe(false);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    test('a newer request from the same tab replaces the pending one', async () => {
      const first = ask();
      const firstId = lastRequest().id;
      const second = ask({ relyingPartyId: 'other.example.test' });
      const secondId = lastRequest().id;
      expect(secondId).not.toBe(firstId);
      expect(first).toHaveBeenCalledTimes(1);
      expect(first).toHaveBeenCalledWith();
      expect(cancels()).toEqual([{ id: firstId }]);
      expect(await respond({ id: firstId, credentialId: 'cred-alice' })).toBe(false);
      expect(await respond({ id: secondId, credentialId: 'cred-alice' })).toBe(true);
      expect(second).toHaveBeenCalledWith('cred-alice');
      expect(first).toHaveBeenCalledTimes(1);
    });

    test('requests from different tabs stay separate', async () => {
      const first = ask();
      const firstId = lastRequest().id;
      guest = makeContents({ hostWebContents: host });
      const second = ask();
      expect(first).not.toHaveBeenCalled();
      expect(await respond({ id: firstId, credentialId: 'cred-bob' })).toBe(true);
      expect(first).toHaveBeenCalledWith('cred-bob');
      expect(second).not.toHaveBeenCalled();
    });

    test('answered choosers leave no listeners behind', async () => {
      ask();
      await respond({ id: lastRequest().id, credentialId: 'cred-alice' });
      expect(guest.listenerCount('did-navigate')).toBe(0);
      expect(guest.listenerCount('did-frame-navigate')).toBe(0);
      expect(guest.listenerCount('destroyed')).toBe(0);
      expect(guest.listenerCount('render-process-gone')).toBe(0);
      expect(host.listenerCount('destroyed')).toBe(0);
    });

    test('a window that cannot be sent to cancels at once', () => {
      host.send.mockImplementation(() => {
        throw new Error('gone');
      });
      const callback = ask();
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith();
    });
  });
});

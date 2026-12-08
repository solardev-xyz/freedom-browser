const IPC = require('../../shared/ipc-channels');
const {
  createTempUserDataDir,
  loadMainModule,
  removeTempUserDataDir,
} = require('../../../test/helpers/main-process-test-utils');

// Flush the promise chain grantWithOsGate rides on.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeFakeSession() {
  const session = {
    requestHandler: null,
    checkHandler: null,
    setPermissionRequestHandler: jest.fn((handler) => {
      session.requestHandler = handler;
    }),
    setPermissionCheckHandler: jest.fn((handler) => {
      session.checkHandler = handler;
    }),
  };
  return session;
}

let nextHostId = 1;

// Every host (chrome window) a test made, so `respond` can answer a prompt
// from the window it was actually sent to — the only one allowed to.
const allHosts = [];

// The host a prompt id was sent to (the most recent one, should ids repeat
// across tests' hosts).
function hostOfPrompt(id) {
  for (let i = allHosts.length - 1; i >= 0; i -= 1) {
    const sent = allHosts[i].send.mock.calls.some(
      ([ch, payload]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST && payload?.id === id
    );
    if (sent) return allHosts[i];
  }
  return null;
}

// Answer a prompt over IPC the way the chrome does. `from` overrides the
// sender (a different window); by default it is the window that got it.
function respondVia(ctx, response, from) {
  const sender = from === undefined ? hostOfPrompt(response?.id) || { id: -1 } : from;
  return ctx.ipcMain.handlers.get(IPC.PERMISSIONS_PROMPT_RESPONSE)({ sender }, response);
}

function makeHost() {
  const host = {
    id: nextHostId++,
    send: jest.fn(),
    destroyed: false,
    destroyedCallbacks: [],
    once: jest.fn((event, cb) => {
      if (event === 'destroyed') host.destroyedCallbacks.push(cb);
    }),
    isDestroyed: () => host.destroyed,
    destroy() {
      host.destroyed = true;
      for (const cb of host.destroyedCallbacks) cb();
    },
  };
  allHosts.push(host);
  return host;
}

let nextGuestId = 100;

// Fake requesting webContents (webview guest): EventEmitter semantics for
// the did-navigate/destroyed lifecycle hooks the manager installs.
function makeGuest(url, host) {
  const { EventEmitter } = require('events');
  const guest = new EventEmitter();
  guest.id = nextGuestId++;
  guest.hostWebContents = host;
  guest.currentUrl = url;
  guest.destroyed = false;
  guest.getURL = () => guest.currentUrl;
  guest.isDestroyed = () => guest.destroyed;
  guest.navigate = (nextUrl) => {
    guest.currentUrl = nextUrl || guest.currentUrl;
    guest.emit('did-navigate');
  };
  guest.destroy = () => {
    guest.destroyed = true;
    guest.emit('destroyed');
  };
  return guest;
}

describe('permissions-manager', () => {
  let userDataDir;
  let ctx;
  let session;
  let systemPreferences;

  const load = (options = {}) => {
    systemPreferences = {
      askForMediaAccess: jest.fn(() => Promise.resolve(true)),
      ...(options.systemPreferences || {}),
    };
    ctx = loadMainModule(require.resolve('./permissions-manager'), {
      userDataDir,
      electronOverrides: { systemPreferences },
    });
    session = makeFakeSession();
    ctx.mod.installPermissionHandlers(session);
    ctx.mod.registerPermissionsIpc();
    return ctx;
  };

  // Ask for a permission; returns the callback mock. Pass `guest` to
  // issue several requests from the same tab.
  const request = (
    permission,
    { url = 'https://example.com/page', host, guest, details = {} } = {}
  ) => {
    const callback = jest.fn();
    const wc = guest || makeGuest(url, host);
    session.requestHandler(wc, permission, callback, { requestingUrl: url, ...details });
    return callback;
  };

  // The last prompt payload sent to a host window.
  const lastPrompt = (host) => {
    const calls = host.send.mock.calls.filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST);
    return calls.length ? calls[calls.length - 1][1] : null;
  };

  const promptCount = (host) =>
    host.send.mock.calls.filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST).length;

  const cancelPayloads = (host) =>
    host.send.mock.calls.filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_CANCEL).map(([, p]) => p);

  const respond = async (response, from) => respondVia(ctx, response, from);

  beforeEach(() => {
    userDataDir = createTempUserDataDir();
    nextHostId = 1;
    allHosts.length = 0;
    nextGuestId = 100;
  });

  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  test('pointerLock and fullscreen stay auto-allowed', () => {
    load();
    const host = makeHost();
    expect(request('pointerLock', { host })).toHaveBeenCalledWith(true);
    expect(request('fullscreen', { host })).toHaveBeenCalledWith(true);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('clipboard writes are auto-allowed without a prompt (reads still prompt)', () => {
    load();
    const host = makeHost();
    expect(request('clipboard-sanitized-write', { host })).toHaveBeenCalledWith(true);
    expect(host.send).not.toHaveBeenCalled();
    expect(
      session.checkHandler(null, 'clipboard-sanitized-write', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
      })
    ).toBe(true);

    // Reading remains a prompted permission.
    expect(request('clipboard-read', { host })).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenCalledWith(
      IPC.PERMISSIONS_PROMPT_REQUEST,
      expect.objectContaining({ keys: ['clipboard-read'] })
    );
  });

  test('non-promptable permissions (hid, serial, unknown) are denied without a prompt', () => {
    load();
    const host = makeHost();
    for (const permission of ['hid', 'serial', 'unknown']) {
      expect(request(permission, { host })).toHaveBeenCalledWith(false);
    }
    expect(host.send).not.toHaveBeenCalled();
  });

  describe('screen sharing (#951)', () => {
    test('display-capture opens the screen-share picker, never the permission prompt', () => {
      load();
      const host = makeHost();
      const guest = makeGuest('https://meet.example.com/room', host);
      const external = require('../external-protocol');
      external.trackUserGestures(guest);
      guest.emit('input-event', {}, { type: 'mouseDown' });
      const callback = jest.fn();
      session.requestHandler(guest, 'display-capture', callback, {
        mediaTypes: ['video'],
        requestingUrl: 'https://meet.example.com/room',
        isMainFrame: true,
      });
      expect(callback).not.toHaveBeenCalled();
      expect(host.send).toHaveBeenCalledWith(
        IPC.SCREEN_SHARE_PICKER_OPEN,
        expect.objectContaining({ origin: 'https://meet.example.com', guestId: guest.id })
      );
      expect(host.send).not.toHaveBeenCalledWith(IPC.PERMISSIONS_PROMPT_REQUEST, expect.anything());
    });

    test('display-capture checks report allowed for a site, and nothing is stored', () => {
      load();
      expect(
        session.checkHandler(null, 'display-capture', 'https://meet.example.com', {
          requestingUrl: 'https://meet.example.com/room',
        })
      ).toBe(true);
      expect(
        session.checkHandler(null, 'display-capture', 'file:///pages/settings.html', {
          requestingUrl: 'file:///pages/settings.html',
        })
      ).toBe(false);
      expect(ctx.mod.getAllSitePermissions()).toEqual({});
    });

    test('the display-media handler is installed with the permission handlers', () => {
      load();
      const withDisplayMedia = { ...makeFakeSession(), setDisplayMediaRequestHandler: jest.fn() };
      ctx.mod.installPermissionHandlers(withDisplayMedia);
      expect(withDisplayMedia.setDisplayMediaRequestHandler).toHaveBeenCalledWith(
        expect.any(Function)
      );
    });
  });

  test('requests without a usable site origin are denied', () => {
    load();
    const host = makeHost();
    const callback = jest.fn();
    session.requestHandler(
      makeGuest('file:///pages/settings.html', host),
      'notifications',
      callback,
      { requestingUrl: 'file:///pages/settings.html' }
    );
    expect(callback).toHaveBeenCalledWith(false);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('no stored decision → prompt goes to the requesting window with the requester identity', () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const callback = request('notifications', { host, guest });

    expect(callback).not.toHaveBeenCalled();
    const prompt = lastPrompt(host);
    expect(prompt).toMatchObject({
      origin: 'https://example.com',
      permission: 'notifications',
      keys: ['notifications'],
      guestId: guest.id,
    });
    expect(typeof prompt.id).toBe('number');
  });

  test('onchain prompts show the standard contract-and-chain identity', () => {
    load();
    const host = makeHost();
    const address = '0x00000095643cffa7d9fae407a84dfcb6406456c6';
    const internalUrl = `web3://${address}.eip155-100/swap`;
    const guest = makeGuest(internalUrl, host);
    const callback = request('notifications', { host, guest, url: internalUrl });

    expect(callback).not.toHaveBeenCalled();
    expect(lastPrompt(host)).toMatchObject({
      origin: `web3://${address}:100`,
      permission: 'notifications',
      guestId: guest.id,
    });
  });

  test('allow + remember persists and later requests skip the prompt', async () => {
    load();
    const host = makeHost();
    const callback = request('notifications', { host });
    const prompt = lastPrompt(host);

    await respond({ id: prompt.id, decision: 'allow', remember: true });
    await flush();
    expect(callback).toHaveBeenCalledWith(true);

    // Persisted to the store…
    expect(ctx.mod.getDecisionsForOrigin('https://example.com')).toEqual({
      notifications: { decision: 'allow', remembered: true },
    });

    // …and the next request grants silently.
    host.send.mockClear();
    const second = request('notifications', { host });
    await flush();
    expect(second).toHaveBeenCalledWith(true);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('deny + remember persists and later requests are denied silently', async () => {
    load();
    const host = makeHost();
    const callback = request('geolocation', { host });
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: true });
    expect(callback).toHaveBeenCalledWith(false);

    host.send.mockClear();
    const second = request('geolocation', { host });
    expect(second).toHaveBeenCalledWith(false);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('unremembered decisions apply for the session only', async () => {
    load();
    const host = makeHost();
    const callback = request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: false });
    await flush();
    expect(callback).toHaveBeenCalledWith(true);

    // Nothing persisted…
    const storeCtx = loadMainModule(require.resolve('./permissions-store'), { userDataDir });
    expect(storeCtx.mod.getAllDecisions()).toEqual({});

    // …but a reload of the manager module (fresh session state, same
    // profile dir) must re-prompt — session decisions don't survive.
    load();
    const freshHost = makeHost();
    const again = request('notifications', { host: freshHost });
    expect(again).not.toHaveBeenCalled();
    expect(lastPrompt(freshHost)).not.toBeNull();
  });

  test('session-only allow is honored within the same run', async () => {
    load();
    const host = makeHost();
    request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: false });
    await flush();

    host.send.mockClear();
    const second = request('notifications', { host });
    await flush();
    expect(second).toHaveBeenCalledWith(true);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('dismiss denies once and records nothing', async () => {
    load();
    const host = makeHost();
    const callback = request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'dismiss' });
    expect(callback).toHaveBeenCalledWith(false);

    // The very next request prompts again.
    host.send.mockClear();
    const second = request('notifications', { host });
    expect(second).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });

  // #364: dismissal embargo (Chromium parity). A dismiss stays a deny-once
  // that records nothing for the first two — the site can ask again — but
  // the third in a row records a session-only deny, so a page cannot hold
  // the prompt up forever by re-asking after every Escape.
  describe('dismissal embargo', () => {
    const ORIGIN = 'https://example.com';

    const checkNotifications = () =>
      session.checkHandler(null, 'notifications', ORIGIN, {
        requestingUrl: 'https://example.com/page',
      });

    // Ask, then dismiss the prompt that appears. Returns false when no
    // prompt was raised (the request was answered silently instead).
    const askAndDismiss = async (host, { permission = 'notifications', guest } = {}) => {
      host.send.mockClear();
      const callback = request(permission, { host, guest });
      const prompt = lastPrompt(host);
      if (!prompt) return false;
      await respond({ id: prompt.id, decision: 'dismiss' });
      await flush();
      expect(callback).toHaveBeenCalledWith(false);
      return true;
    };

    test('the third dismissal embargoes: the next request is denied with no prompt', async () => {
      load();
      const host = makeHost();

      // Dismissals one and two keep the status quo — nothing recorded, the
      // site is asked again (the deny-once contract the e2e spec pins).
      expect(await askAndDismiss(host)).toBe(true);
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(checkNotifications()).toBe(true);

      // The third records the embargo as a session-only deny.
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });

      // The fourth request is denied outright — no prompt is enqueued, and
      // the check path reports denied so the page reads "denied".
      host.send.mockClear();
      const fourth = request('notifications', { host });
      expect(fourth).toHaveBeenCalledWith(false);
      expect(promptCount(host)).toBe(0);
      expect(checkNotifications()).toBe(false);

      // Nothing was persisted: the embargo dies with the run.
      const storeCtx = loadMainModule(require.resolve('./permissions-store'), { userDataDir });
      expect(storeCtx.mod.getAllDecisions()).toEqual({});
    });

    test('an allow resets the counter; a block neither counts nor carries one over', async () => {
      load();
      const host = makeHost();
      const count = () => ctx.mod._getDismissCount(ORIGIN, 'notifications');

      await askAndDismiss(host);
      await askAndDismiss(host);
      expect(count()).toBe(2);

      // The user finally answers: Allow. Two dismissals ago is not two
      // dismissals away from an embargo any more.
      request('notifications', { host });
      await respond({ id: lastPrompt(host).id, decision: 'allow', remember: false });
      await flush();
      expect(count()).toBe(0);

      // Same for a Block: it is a decision, not a dismissal — it must not
      // add to the count, nor leave an earlier one standing.
      ctx.mod.revokeDecision(ORIGIN, 'notifications');
      await askAndDismiss(host);
      await askAndDismiss(host);
      expect(count()).toBe(2);
      request('notifications', { host });
      await respond({ id: lastPrompt(host).id, decision: 'deny', remember: false });
      await flush();
      expect(count()).toBe(0);

      // Three blocks in a row are three decisions, not three dismissals.
      ctx.mod.revokeDecision(ORIGIN, 'notifications');
      for (let i = 0; i < 3; i += 1) {
        request('notifications', { host });
        await respond({ id: lastPrompt(host).id, decision: 'deny', remember: false });
        await flush();
        ctx.mod.revokeDecision(ORIGIN, 'notifications');
      }
      expect(count()).toBe(0);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
    });

    test('requests invalidated by navigation or a closing window are not dismissals', async () => {
      load();
      const host = makeHost();
      const count = () => ctx.mod._getDismissCount(ORIGIN, 'notifications');

      // Four documents in a row ask and are navigated away from before the
      // user answers. None of that is a user dismissal.
      for (let i = 0; i < 4; i += 1) {
        const guest = makeGuest('https://example.com/page', host);
        const callback = request('notifications', { host, guest });
        expect(lastPrompt(host)).not.toBeNull();
        guest.navigate('https://example.com/elsewhere');
        expect(callback).toHaveBeenCalledWith(false);
      }
      expect(count()).toBe(0);

      // Same for the window closing on a pending prompt.
      const closingHost = makeHost();
      const guest = makeGuest('https://example.com/page', closingHost);
      request('notifications', { host: closingHost, guest });
      closingHost.destroy();
      expect(count()).toBe(0);

      // So the site is still asked, and is still three real dismissals
      // away from the embargo.
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(await askAndDismiss(host)).toBe(true);
      expect(await askAndDismiss(host)).toBe(true);
      expect(count()).toBe(2);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
    });

    test('revokeDecision clears the counter as well as the deny, so the site can ask again', async () => {
      load();
      const host = makeHost();

      for (let i = 0; i < 3; i += 1) await askAndDismiss(host);
      host.send.mockClear();
      expect(request('notifications', { host })).toHaveBeenCalledWith(false);
      expect(promptCount(host)).toBe(0);

      expect(ctx.mod.revokeDecision(ORIGIN, 'notifications')).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(0);

      // Asking prompts again — and the next dismissal is the first of a
      // fresh three, not the fourth of the old run (which would re-embargo
      // the origin immediately and make "Remove" meaningless).
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
    });

    test('revokeOrigin and revokeAll clear the counter too', async () => {
      load();
      const host = makeHost();

      for (let i = 0; i < 3; i += 1) await askAndDismiss(host);
      expect(ctx.mod.revokeOrigin(ORIGIN)).toBe(true);
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(0);
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});

      for (let i = 0; i < 2; i += 1) await askAndDismiss(host);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toMatchObject({
        notifications: { embargoed: true },
      });
      expect(ctx.mod.revokeAll()).toBe(true);
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(0);
      expect(await askAndDismiss(host)).toBe(true);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
    });

    test('the embargo is per permission key: dismissing one leaves the others askable', async () => {
      load();
      const host = makeHost();

      for (let i = 0; i < 3; i += 1) await askAndDismiss(host, { permission: 'geolocation' });
      host.send.mockClear();
      expect(request('geolocation', { host })).toHaveBeenCalledWith(false);
      expect(promptCount(host)).toBe(0);

      // Notifications were never dismissed — still prompted for.
      const callback = request('notifications', { host });
      expect(callback).not.toHaveBeenCalled();
      expect(lastPrompt(host).keys).toEqual(['notifications']);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({
        geolocation: { decision: 'deny', remembered: false, embargoed: true },
      });
    });

    test('dismissals are per origin', async () => {
      load();
      const host = makeHost();
      const other = 'https://other.example';

      for (let i = 0; i < 2; i += 1) await askAndDismiss(host);
      host.send.mockClear();
      const callback = request('notifications', { host, url: `${other}/page` });
      await respond({ id: lastPrompt(host).id, decision: 'dismiss' });
      await flush();
      expect(callback).toHaveBeenCalledWith(false);

      // example.com is at two, other.example at one — neither embargoed.
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(2);
      expect(ctx.mod._getDismissCount(other, 'notifications')).toBe(1);
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(ctx.mod.getDecisionsForOrigin(other)).toEqual({});
    });
  });

  test('one prompt at a time per tab; the queue advances on response', async () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://one.example/page', host);
    const first = request('notifications', { host, guest, url: 'https://one.example/page' });
    const second = request('geolocation', { host, guest, url: 'https://one.example/page' });

    // Only the first prompt is on screen.
    expect(promptCount(host)).toBe(1);
    const prompt1 = lastPrompt(host);
    expect(prompt1.keys).toEqual(['notifications']);

    await respond({ id: prompt1.id, decision: 'allow', remember: false });
    await flush();
    expect(first).toHaveBeenCalledWith(true);

    const prompt2 = lastPrompt(host);
    expect(prompt2.keys).toEqual(['geolocation']);
    await respond({ id: prompt2.id, decision: 'deny', remember: false });
    expect(second).toHaveBeenCalledWith(false);
  });

  test('identical origin+permission requests from the same tab coalesce onto one prompt', async () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const first = request('notifications', { host, guest });
    const second = request('notifications', { host, guest });

    expect(promptCount(host)).toBe(1);

    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: false });
    await flush();
    expect(first).toHaveBeenCalledWith(true);
    expect(second).toHaveBeenCalledWith(true);
  });

  test('same-origin requests from different tabs stay separate prompts with their own guestId', () => {
    load();
    const host = makeHost();
    const guestA = makeGuest('https://example.com/page', host);
    const guestB = makeGuest('https://example.com/other', host);
    request('notifications', { host, guest: guestA });
    request('notifications', { host, guest: guestB });

    const prompts = host.send.mock.calls
      .filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST)
      .map(([, payload]) => payload);
    expect(prompts).toHaveLength(2);
    expect(prompts[0].guestId).toBe(guestA.id);
    expect(prompts[1].guestId).toBe(guestB.id);
    expect(prompts[0].id).not.toBe(prompts[1].id);
  });

  // docs/security-audit-electron.md, O-12: a prompt answer is bound to the
  // chrome window the prompt was shown in, and its id can't be guessed.
  test('only the window that owns a prompt can answer it', async () => {
    load();
    const owner = makeHost();
    const other = makeHost();
    const callback = request('notifications', { host: owner });
    const { id } = lastPrompt(owner);

    expect(await respond({ id, decision: 'allow', remember: true }, other)).toBe(false);
    expect(await respond({ id, decision: 'allow', remember: true }, {})).toBe(false);
    expect(await respond({ id, decision: 'allow', remember: true }, null)).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    expect(ctx.mod.getDecisionsForOrigin('https://example.com').notifications).toBeUndefined();

    // The owner's own answer still lands.
    expect(await respond({ id, decision: 'deny', remember: false }, owner)).toBe(true);
    expect(callback).toHaveBeenCalledWith(false);
  });

  test('prompt ids are random, not sequential', () => {
    load();
    const host = makeHost();
    for (let i = 0; i < 8; i += 1) {
      request('notifications', { host, url: `https://site${i}.example/` });
    }
    // One prompt in flight per tab: each request above is its own tab.
    const ids = host.send.mock.calls
      .filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST)
      .map(([, payload]) => payload.id);
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);
    for (const id of ids) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
    // A counter would give n, n+1, n+2, …; random ids essentially never
    // land next to each other.
    const sorted = [...ids].sort((a, b) => a - b);
    const gaps = sorted.slice(1).map((id, i) => id - sorted[i]);
    expect(gaps.every((gap) => gap > 1000)).toBe(true);
  });

  test('destroying the window denies everything still pending', () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const active = request('notifications', { host, guest });
    const queued = request('geolocation', { host, guest });

    host.destroy();
    expect(active).toHaveBeenCalledWith(false);
    expect(queued).toHaveBeenCalledWith(false);
  });

  test('requesting document navigation invalidates its prompted and queued requests', async () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const prompted = request('notifications', { host, guest });
    const queued = request('geolocation', { host, guest });
    const promptedId = lastPrompt(host).id;

    guest.navigate('https://example.com/elsewhere');

    // Both requests are denied once, nothing recorded…
    expect(prompted).toHaveBeenCalledWith(false);
    expect(queued).toHaveBeenCalledWith(false);
    expect(ctx.mod.getDecisionsForOrigin('https://example.com')).toEqual({});

    // …the renderer is told to withdraw the on-screen prompt…
    expect(cancelPayloads(host)).toEqual([{ id: promptedId }]);

    // …and a late answer for the stale prompt is a no-op.
    expect(await respond({ id: promptedId, decision: 'allow', remember: true })).toBe(false);
    expect(ctx.mod.getDecisionsForOrigin('https://example.com')).toEqual({});

    // The new document can prompt afresh.
    host.send.mockClear();
    const again = request('notifications', { host, guest });
    expect(again).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });

  test('destroying the requesting webContents cleans up its pending requests', async () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const prompted = request('notifications', { host, guest });
    const queued = request('geolocation', { host, guest });
    const promptedId = lastPrompt(host).id;

    guest.destroy();

    expect(prompted).toHaveBeenCalledWith(false);
    expect(queued).toHaveBeenCalledWith(false);
    expect(cancelPayloads(host)).toEqual([{ id: promptedId }]);
    expect(await respond({ id: promptedId, decision: 'allow', remember: true })).toBe(false);

    // Other tabs are unaffected.
    host.send.mockClear();
    const other = request('notifications', { host });
    expect(other).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });

  test("another tab's navigation does not dismiss a background tab's pending request", async () => {
    load();
    const host = makeHost();
    const requester = makeGuest('https://example.com/page', host);
    const otherTab = makeGuest('https://other.example/page', host);

    const callback = request('notifications', { host, guest: requester });
    const promptId = lastPrompt(host).id;
    expect(lastPrompt(host).guestId).toBe(requester.id);

    // The user navigates a DIFFERENT tab (e.g. the active one, or any
    // tab that isn't the requester). Even one with its own pending
    // prompt state must not touch the requester's request.
    request('geolocation', { host, guest: otherTab });
    otherTab.navigate('https://other.example/next');

    expect(callback).not.toHaveBeenCalled();
    expect(cancelPayloads(host)).not.toContainEqual({ id: promptId });

    // The requester's prompt is still answerable.
    await respond({ id: promptId, decision: 'allow', remember: false });
    await flush();
    expect(callback).toHaveBeenCalledWith(true);
  });

  test('media requests split by mediaTypes and store per-device decisions', async () => {
    load();
    const host = makeHost();

    const cameraOnly = request('media', { host, details: { mediaTypes: ['video'] } });
    expect(lastPrompt(host).keys).toEqual(['camera']);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();
    expect(cameraOnly).toHaveBeenCalledWith(true);

    const both = request('media', { host, details: { mediaTypes: ['video', 'audio'] } });
    // Camera is already allowed, but the mic half is undecided → prompt.
    expect(lastPrompt(host).keys).toEqual(['camera', 'microphone']);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();
    expect(both).toHaveBeenCalledWith(true);

    expect(ctx.mod.getDecisionsForOrigin('https://example.com')).toEqual({
      camera: { decision: 'allow', remembered: true },
      microphone: { decision: 'allow', remembered: true },
    });
  });

  test('media request with no camera/mic mediaTypes is denied', () => {
    load();
    const host = makeHost();
    const callback = request('media', { host, details: { mediaTypes: [] } });
    expect(callback).toHaveBeenCalledWith(false);
    expect(host.send).not.toHaveBeenCalled();
  });

  test('macOS: OS-level media denial fails the grant and notifies the window', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      load({
        systemPreferences: { askForMediaAccess: jest.fn(() => Promise.resolve(false)) },
      });
      const host = makeHost();
      const callback = request('media', { host, details: { mediaTypes: ['audio'] } });
      await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
      await flush();

      expect(systemPreferences.askForMediaAccess).toHaveBeenCalledWith('microphone');
      expect(callback).toHaveBeenCalledWith(false);
      const osDenied = host.send.mock.calls.find(([ch]) => ch === IPC.PERMISSIONS_OS_DENIED);
      expect(osDenied[1]).toEqual({
        origin: 'https://example.com',
        permissions: ['microphone'],
      });
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  // #361: the check handler is boolean-only, so it answers false ONLY for a
  // recorded deny. An undecided permission reports allowed — reporting it as
  // denied made sites that gate on navigator.permissions.query (Google Meet)
  // show their "blocked" state and never ask, so the prompt never fired.
  test('check handler: only recorded denies fail; media checks use mediaType', async () => {
    load();
    const host = makeHost();

    const check = (permission, details = {}) =>
      session.checkHandler(null, permission, 'https://example.com', {
        requestingUrl: 'https://example.com/page',
        ...details,
      });

    // Undecided → true, so the page proceeds to the request path (which
    // prompts) instead of treating the site as blocked.
    expect(check('notifications')).toBe(true);
    expect(check('media', { mediaType: 'video' })).toBe(true);
    expect(check('geolocation')).toBe(true);

    request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    expect(check('notifications')).toBe(true);
    expect(session.checkHandler(null, 'pointerLock', 'https://example.com', {})).toBe(true);
    // Non-promptable permissions stay denied regardless.
    expect(session.checkHandler(null, 'hid', 'https://example.com', {})).toBe(false);
    expect(session.checkHandler(null, 'serial', 'https://example.com', {})).toBe(false);
    // …as do origins that can never be prompted for.
    expect(
      session.checkHandler(null, 'notifications', 'file:///pages/settings.html', {
        requestingUrl: 'file:///pages/settings.html',
      })
    ).toBe(false);

    // A session-only deny (unremembered Block) fails the check.
    request('geolocation', { host });
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: false });
    await flush();
    expect(check('geolocation')).toBe(false);

    // Media check: camera allowed, mic denied persistently.
    request('media', { host, details: { mediaTypes: ['video'] } });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();
    request('media', { host, details: { mediaTypes: ['audio'] } });
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: true });
    await flush();

    const details = (mediaType) => ({ requestingUrl: 'https://example.com/x', mediaType });
    expect(session.checkHandler(null, 'media', 'https://example.com', details('video'))).toBe(true);
    // A persistent deny fails the check.
    expect(session.checkHandler(null, 'media', 'https://example.com', details('audio'))).toBe(
      false
    );
    // No concrete device type → either device being denied answers the check.
    expect(session.checkHandler(null, 'media', 'https://example.com', details(undefined))).toBe(
      false
    );
  });

  test('check handler: an undecided media check passes even with no mediaType', () => {
    load();
    const details = (mediaType) => ({ requestingUrl: 'https://example.com/x', mediaType });
    expect(session.checkHandler(null, 'media', 'https://example.com', details(undefined))).toBe(
      true
    );
    expect(session.checkHandler(null, 'media', 'https://example.com', details('audio'))).toBe(true);
  });

  // Regression guard for #361: reporting undecided permissions as allowed in
  // the CHECK path must not leak into the REQUEST path — an undecided media
  // request still has to raise the anchored prompt rather than pass silently.
  test('an undecided media request still prompts after the check-handler change', () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);

    expect(
      session.checkHandler(null, 'media', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
        mediaType: 'video',
      })
    ).toBe(true);

    const callback = request('media', { host, guest, details: { mediaTypes: ['video', 'audio'] } });
    expect(callback).not.toHaveBeenCalled();
    expect(lastPrompt(host)).toMatchObject({
      origin: 'https://example.com',
      permission: 'media',
      keys: ['camera', 'microphone'],
      guestId: guest.id,
    });
  });

  test('revoke IPC clears stored and session decisions', async () => {
    load();
    const host = makeHost();

    request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();
    request('geolocation', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: false });
    await flush();

    expect(await ctx.ipcMain.invoke(IPC.PERMISSIONS_GET_FOR_ORIGIN, 'https://example.com')).toEqual(
      {
        notifications: { decision: 'allow', remembered: true },
        geolocation: { decision: 'allow', remembered: false },
      }
    );

    await ctx.ipcMain.invoke(IPC.PERMISSIONS_REVOKE, 'https://example.com', 'notifications');
    expect(await ctx.ipcMain.invoke(IPC.PERMISSIONS_GET_FOR_ORIGIN, 'https://example.com')).toEqual(
      {
        geolocation: { decision: 'allow', remembered: false },
      }
    );

    await ctx.ipcMain.invoke(IPC.PERMISSIONS_REVOKE_ORIGIN, 'https://example.com');
    expect(await ctx.ipcMain.invoke(IPC.PERMISSIONS_GET_FOR_ORIGIN, 'https://example.com')).toEqual(
      {}
    );

    // Revoked session grant prompts again.
    host.send.mockClear();
    const again = request('geolocation', { host });
    expect(again).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });

  test('revoke-all clears every origin', async () => {
    load();
    const host = makeHost();
    request('notifications', { host });
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    await ctx.ipcMain.invoke(IPC.PERMISSIONS_REVOKE_ALL);
    expect(await ctx.ipcMain.invoke(IPC.PERMISSIONS_GET_ALL)).toEqual({});
  });

  test('null-origin documents (data:, about:srcdoc) are denied without a prompt', () => {
    load();
    const host = makeHost();
    for (const url of [
      'data:text/html,<script>x</script>',
      'about:srcdoc',
      'not a parseable url at all',
    ]) {
      const callback = request('notifications', { url, host });
      expect(callback).toHaveBeenCalledWith(false);
    }
    expect(promptCount(host)).toBe(0);
  });

  test('host destroyed-listener is disarmed when its last guest goes away', () => {
    load();
    const host = makeHost();
    host.removeListener = jest.fn();
    const guest = makeGuest('https://example.com/page', host);
    request('notifications', { host, guest });
    expect(host.once).toHaveBeenCalledTimes(1);

    guest.destroy();
    expect(host.removeListener).toHaveBeenCalledWith('destroyed', host.destroyedCallbacks[0]);

    // A fresh prompt cycle re-arms exactly one listener.
    const guest2 = makeGuest('https://example.com/other', host);
    request('notifications', { host, guest: guest2 });
    expect(host.once).toHaveBeenCalledTimes(2);
  });

  test('bzz name-host and raw-hash origins stay distinct', async () => {
    load();
    const host = makeHost();
    const hash = 'a'.repeat(64);

    request('notifications', { host, url: 'bzz://myapp.eth/index.html' });
    expect(lastPrompt(host).origin).toBe('myapp.eth');
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    // Same site served by raw hash is a different origin → prompts.
    host.send.mockClear();
    const viaHash = request('notifications', { host, url: `bzz://${hash}/index.html` });
    expect(viaHash).not.toHaveBeenCalled();
    expect(lastPrompt(host).origin).toBe(`bzz://${hash}`);
  });
});

// PRIVATE MODE GUARD coverage: decisions made in private windows are
// session-only — never persisted (remember included), scoped to the
// window's partition, dropped by clearPrivateDecisions on window close.
describe('permissions-manager private windows', () => {
  const PARTITION = 'private-test-partition';

  let userDataDir;
  let ctx;
  let normalSession;
  let privateSession;
  let log;

  const load = () => {
    log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    ctx = loadMainModule(require.resolve('./permissions-manager'), {
      userDataDir,
      electronOverrides: {
        systemPreferences: { askForMediaAccess: jest.fn(() => Promise.resolve(true)) },
      },
      extraMocks: {
        [require.resolve('../logger')]: () => log,
        // The indicator query resolves the asking window's scope through the
        // private-window registry (BrowserWindow identity). These suites run
        // no real windows, so senders name their partition directly.
        [require.resolve('../private/private-windows')]: () => ({
          getPartitionForWebContents: (webContents) => webContents?.privatePartition || null,
        }),
      },
    });
    normalSession = makeFakeSession();
    privateSession = makeFakeSession();
    ctx.mod.installPermissionHandlers(normalSession);
    ctx.mod.installPermissionHandlers(privateSession, { privatePartition: PARTITION });
    ctx.mod.registerPermissionsIpc();
    return ctx;
  };

  const requestOn = (session, permission, host, url = 'https://example.com/page', guest) => {
    const callback = jest.fn();
    session.requestHandler(guest || makeGuest(url, host), permission, callback, {
      requestingUrl: url,
    });
    return callback;
  };

  const lastPrompt = (host) => {
    const calls = host.send.mock.calls.filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST);
    return calls.length ? calls[calls.length - 1][1] : null;
  };

  const respond = async (response, from) => respondVia(ctx, response, from);

  // The address-bar indicator/popover query, asked by ONE window's chrome:
  // `partition` names a private window's scope, null a normal window's.
  const decisionsIn = (partition, origin = 'https://example.com') =>
    ctx.ipcMain.handlers.get(IPC.PERMISSIONS_GET_FOR_ORIGIN)(
      { sender: { privatePartition: partition } },
      origin
    );

  beforeEach(() => {
    userDataDir = createTempUserDataDir();
    nextHostId = 1;
    allHosts.length = 0;
    nextGuestId = 100;
  });

  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  test('allow with "remember" in a private window is never persisted', async () => {
    load();
    const host = makeHost();
    const callback = requestOn(privateSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();
    expect(callback).toHaveBeenCalledWith(true);

    // Nothing lands in permissions.json…
    const storeCtx = loadMainModule(require.resolve('./permissions-store'), { userDataDir });
    expect(storeCtx.mod.getAllDecisions()).toEqual({});
  });

  // PRIVATE MODE GUARD (permission logging): log.info lands in the
  // persistent <userData>/logs/main.log, which outlives the window — an
  // origin a private tab prompted for must not be recorded there, least of
  // all on a line that also labels it as private browsing.
  test('a private prompt answer never writes the origin to the persistent log', async () => {
    load();
    const host = makeHost();
    const url = 'https://secret-private.example/page';

    requestOn(privateSession, 'notifications', host, url);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    // A dismissal takes the other logging branch.
    requestOn(privateSession, 'geolocation', host, url);
    await respond({ id: lastPrompt(host).id, decision: 'dismiss' });
    await flush();

    const lines = log.info.mock.calls.map((call) => call.join(' '));
    // The decisions are still traced...
    expect(lines.some((line) => line.includes('allow notifications'))).toBe(true);
    expect(lines.some((line) => line.includes('dismissed geolocation'))).toBe(true);
    // ...without the origin.
    expect(lines.join('\n')).not.toContain('secret-private.example');

    // Normal windows keep the diagnostic origin.
    const normalHost = makeHost();
    requestOn(normalSession, 'notifications', normalHost, 'https://public.example/page');
    await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: false });
    await flush();
    expect(log.info.mock.calls.map((call) => call.join(' ')).join('\n')).toContain(
      'public.example'
    );
  });

  test('a private decision applies silently within the window but not to normal windows', async () => {
    load();
    const host = makeHost();
    requestOn(privateSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    // Same private session: silent grant, no second prompt.
    host.send.mockClear();
    const second = requestOn(privateSession, 'notifications', host);
    await flush();
    expect(second).toHaveBeenCalledWith(true);
    expect(host.send).not.toHaveBeenCalled();

    // Check handler agrees per session.
    expect(
      privateSession.checkHandler(null, 'notifications', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
      })
    ).toBe(true);
    // The normal window is undecided, which the boolean-only check path
    // reports as allowed (#361) — the request path below is what proves the
    // private grant did not leak.

    // A normal window still prompts for the same origin+permission.
    const normalHost = makeHost();
    const normalCallback = requestOn(normalSession, 'notifications', normalHost);
    expect(normalCallback).not.toHaveBeenCalled();
    expect(lastPrompt(normalHost)).not.toBeNull();
  });

  test('normal-window session decisions do not leak into private windows', async () => {
    load();
    const normalHost = makeHost();
    requestOn(normalSession, 'notifications', normalHost);
    await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: false });
    await flush();

    // The private window must re-prompt.
    const privateHost = makeHost();
    const callback = requestOn(privateSession, 'notifications', privateHost);
    expect(callback).not.toHaveBeenCalled();
    expect(lastPrompt(privateHost)).not.toBeNull();
  });

  test('persisted profile decisions apply inside private windows (inheritance)', async () => {
    load();
    const normalHost = makeHost();
    const normalCallback = requestOn(normalSession, 'notifications', normalHost);
    await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: true });
    await flush();
    expect(normalCallback).toHaveBeenCalledWith(true);

    const privateHost = makeHost();
    const callback = requestOn(privateSession, 'notifications', privateHost);
    await flush();
    expect(callback).toHaveBeenCalledWith(true);
    expect(lastPrompt(privateHost)).toBeNull();
  });

  // The per-guest binding (prompt tied to the requesting tab + its
  // document generation) must hold for private sessions too: an answer
  // that lands after the requesting document navigated is denied once and
  // records nothing — not even a partition-scoped decision.
  test('a stale answer in a private window is denied and records nothing', async () => {
    load();
    const host = makeHost();
    const guest = makeGuest('https://example.com/page', host);
    const callback = requestOn(
      privateSession,
      'notifications',
      host,
      'https://example.com/page',
      guest
    );
    const prompt = lastPrompt(host);
    expect(prompt).not.toBeNull();

    guest.navigate('https://other.example/');
    expect(callback).toHaveBeenCalledWith(false);

    expect(await respond({ id: prompt.id, decision: 'allow', remember: true })).toBe(false);
    await flush();

    // Nothing was recorded for the partition — the next ask prompts again.
    host.send.mockClear();
    const again = requestOn(privateSession, 'notifications', host);
    expect(again).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });

  // #361: a deny made inside a private window fails the check in THAT
  // partition only — a normal window that has never been asked is undecided,
  // which the boolean-only check path reports as allowed.
  test('a private-window deny fails the check there but not in a normal window', async () => {
    load();
    const host = makeHost();
    requestOn(privateSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: true });
    await flush();

    const check = (session) =>
      session.checkHandler(null, 'notifications', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
      });
    expect(check(privateSession)).toBe(false);
    expect(check(normalSession)).toBe(true);

    // …and the normal window still prompts rather than granting silently.
    const normalHost = makeHost();
    expect(requestOn(normalSession, 'notifications', normalHost)).not.toHaveBeenCalled();
    expect(lastPrompt(normalHost)).not.toBeNull();
  });

  // Inheritance-on-read is right when the user has NOT answered inside the
  // private window. Once they have, that answer is the more specific and
  // more recent expression of intent and must win — otherwise a normal
  // window persisting "allow" later silently overrides a "deny" the user
  // gave in a still-open private window. Chromium gives an explicit
  // incognito decision precedence within incognito for the same reason.
  test('an explicit private answer outranks a profile decision made afterwards', async () => {
    load();

    // The user denies inside the private window.
    const privateHost = makeHost();
    const denied = requestOn(privateSession, 'notifications', privateHost);
    await respond({ id: lastPrompt(privateHost).id, decision: 'deny', remember: true });
    await flush();
    expect(denied).toHaveBeenCalledWith(false);

    // Later, a normal window persists "allow" for the SAME origin.
    const normalHost = makeHost();
    const normalCallback = requestOn(normalSession, 'notifications', normalHost);
    await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: true });
    await flush();
    expect(normalCallback).toHaveBeenCalledWith(true);

    // The still-open private window keeps denying — silently, no re-prompt.
    privateHost.send.mockClear();
    const again = requestOn(privateSession, 'notifications', privateHost);
    expect(again).toHaveBeenCalledWith(false);
    expect(privateHost.send).not.toHaveBeenCalled();
    expect(
      privateSession.checkHandler(null, 'notifications', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
      })
    ).toBe(false);

    // …and the normal window is unaffected: the profile decision still holds.
    expect(
      normalSession.checkHandler(null, 'notifications', 'https://example.com', {
        requestingUrl: 'https://example.com/page',
      })
    ).toBe(true);
  });

  // A removal, unlike a stored deny, carries no decision that could override
  // a live private grant — so "revoke" has to remove the private tier too,
  // or an open private window keeps granting until it closes.
  describe('revoking also clears live private-window decisions', () => {
    const grantInPrivateWindow = async (host) => {
      requestOn(privateSession, 'notifications', host);
      await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
      await flush();
      expect(
        privateSession.checkHandler(null, 'notifications', 'https://example.com', {
          requestingUrl: 'https://example.com/page',
        })
      ).toBe(true);
    };

    const expectRevoked = (host) => {
      // A revoke leaves the origin undecided, which the boolean-only check
      // path reports as allowed (#361) — the re-prompt below is what proves
      // the grant is gone.
      // Re-prompts rather than silently allowing.
      host.send.mockClear();
      const again = requestOn(privateSession, 'notifications', host);
      expect(again).not.toHaveBeenCalled();
      expect(lastPrompt(host)).not.toBeNull();
    };

    test('revokeDecision', async () => {
      load();
      const host = makeHost();
      await grantInPrivateWindow(host);
      expect(ctx.mod.revokeDecision('https://example.com', 'notifications')).toBe(true);
      expectRevoked(host);
    });

    test('revokeOrigin', async () => {
      load();
      const host = makeHost();
      await grantInPrivateWindow(host);
      expect(ctx.mod.revokeOrigin('https://example.com')).toBe(true);
      expectRevoked(host);
    });

    test('revokeAll', async () => {
      load();
      const host = makeHost();
      await grantInPrivateWindow(host);
      expect(ctx.mod.revokeAll()).toBe(true);
      expectRevoked(host);
    });

    test('a revoke that matches a different origin leaves the private grant alone', async () => {
      load();
      const host = makeHost();
      await grantInPrivateWindow(host);
      expect(ctx.mod.revokeOrigin('https://unrelated.example')).toBe(false);
      expect(
        privateSession.checkHandler(null, 'notifications', 'https://example.com', {
          requestingUrl: 'https://example.com/page',
        })
      ).toBe(true);
    });
  });

  // #366: the address-bar popover lists what applies in THIS window, so its
  // Remove has to lift exactly that — the asking window's own run-scoped tier
  // (and the shared stored one), never the other scope's. Before this, a
  // Remove clicked in a private window also cleared the normal profile's
  // run-scoped decision for the same origin+key, with no trace in the window
  // the user was looking at (and the reverse for a normal window's Remove).
  describe('a window-scoped revoke reaches only the asking window (#366)', () => {
    const ORIGIN = 'https://example.com';
    const URL = 'https://example.com/page';

    // The popover's Remove: `{ scope: 'window' }` marks it window-scoped and
    // main resolves WHICH window from the sender, exactly as the preload
    // sends it. `partition` names a private window's chrome, null a normal
    // window's.
    const revokeFrom = (partition, permission = 'notifications', origin = ORIGIN) =>
      ctx.ipcMain.handlers.get(IPC.PERMISSIONS_REVOKE)(
        { sender: { privatePartition: partition } },
        origin,
        permission,
        { scope: 'window' }
      );

    const revokeOriginFrom = (partition, origin = ORIGIN) =>
      ctx.ipcMain.handlers.get(IPC.PERMISSIONS_REVOKE_ORIGIN)(
        { sender: { privatePartition: partition } },
        origin,
        { scope: 'window' }
      );

    const dismissOn = async (session, host) => {
      host.send.mockClear();
      const callback = requestOn(session, 'notifications', host);
      const prompt = lastPrompt(host);
      expect(prompt).not.toBeNull();
      await respond({ id: prompt.id, decision: 'dismiss' });
      await flush();
      expect(callback).toHaveBeenCalledWith(false);
    };

    const embargo = async (session, host) => {
      for (let i = 0; i < 3; i += 1) await dismissOn(session, host);
    };

    // Silently denied, no prompt — the embargo is still in force here.
    const expectStillEmbargoed = (session, host) => {
      host.send.mockClear();
      expect(requestOn(session, 'notifications', host)).toHaveBeenCalledWith(false);
      expect(lastPrompt(host)).toBeNull();
      expect(session.checkHandler(null, 'notifications', ORIGIN, { requestingUrl: URL })).toBe(
        false
      );
    };

    // Undecided again: the site is asked, and is a full three dismissals
    // away from the next embargo (the counter went with the decision).
    const expectLifted = (session, host) => {
      host.send.mockClear();
      expect(requestOn(session, 'notifications', host)).not.toHaveBeenCalled();
      expect(lastPrompt(host)).not.toBeNull();
    };

    test('Remove in a private window leaves the normal profile embargoed', async () => {
      load();
      const normalHost = makeHost();
      const privateHost = makeHost();
      await embargo(normalSession, normalHost);
      await embargo(privateSession, privateHost);

      expect(await revokeFrom(PARTITION)).toBe(true);

      // The private window's own embargo is lifted, counter and all…
      expect(await decisionsIn(PARTITION)).toEqual({});
      expect(
        ctx.mod._getDismissCount(ORIGIN, 'notifications', { privatePartition: PARTITION })
      ).toBe(0);
      expectLifted(privateSession, privateHost);

      // …and the normal window's is untouched: still denied silently, still
      // shown in its own chrome, still at the embargo threshold (so its next
      // dismissal is not re-embargoing a counter someone else reset).
      expect(await decisionsIn(null)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(3);
      expectStillEmbargoed(normalSession, normalHost);
    });

    test('Remove in a normal window leaves a live private-window decision standing', async () => {
      load();
      const normalHost = makeHost();
      const privateHost = makeHost();

      // A grant the user made inside the private window…
      requestOn(privateSession, 'notifications', privateHost);
      await respond({ id: lastPrompt(privateHost).id, decision: 'allow', remember: true });
      await flush();
      // …and an embargo in a normal window, on the same origin+key.
      await embargo(normalSession, normalHost);

      expect(await revokeFrom(null)).toBe(true);

      expect(await decisionsIn(null)).toEqual({});
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(0);
      expectLifted(normalSession, normalHost);

      // The private window keeps granting — silently, no re-prompt.
      privateHost.send.mockClear();
      const again = requestOn(privateSession, 'notifications', privateHost);
      await flush();
      expect(again).toHaveBeenCalledWith(true);
      expect(lastPrompt(privateHost)).toBeNull();
      expect(await decisionsIn(PARTITION)).toEqual({
        notifications: { decision: 'allow', remembered: false },
      });
    });

    // Same split for the whole-origin form behind `sitePermissions.revokeOrigin`
    // — the popover's sibling entry point, marked window-scoped in the same
    // preload, so it must not drift from the per-permission one.
    test('a window-scoped revokeOrigin is scoped the same way', async () => {
      load();
      const normalHost = makeHost();
      const privateHost = makeHost();
      await embargo(normalSession, normalHost);
      await embargo(privateSession, privateHost);

      expect(await revokeOriginFrom(PARTITION)).toBe(true);

      expect(await decisionsIn(PARTITION)).toEqual({});
      expectLifted(privateSession, privateHost);
      expect(await decisionsIn(null)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });
      expect(ctx.mod._getDismissCount(ORIGIN, 'notifications')).toBe(3);
      expectStillEmbargoed(normalSession, normalHost);
    });

    // The store is the one tier BOTH windows read, and a private window's
    // popover lists it because it inherits it — so a Remove there has to
    // clear it, or the row the user clicked simply stays. That is #366's open
    // question answered: a window-scoped revoke deletes from the shared
    // stored tier, never from another window's run-scoped tier.
    test('Remove in a private window clears the stored decision it inherited', async () => {
      load();
      const normalHost = makeHost();
      const privateHost = makeHost();

      requestOn(normalSession, 'notifications', normalHost);
      await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: true });
      await flush();
      expect(await decisionsIn(PARTITION)).toEqual({
        notifications: { decision: 'allow', remembered: true },
      });

      expect(await revokeFrom(PARTITION)).toBe(true);

      const storeCtx = loadMainModule(require.resolve('./permissions-store'), { userDataDir });
      expect(storeCtx.mod.getAllDecisions()).toEqual({});
      expect(await decisionsIn(PARTITION)).toEqual({});
      expect(await decisionsIn(null)).toEqual({});
      expectLifted(privateSession, privateHost);
    });

    // The Settings path has no scope marker and stays profile-wide, including
    // the sweep through live private partitions that "Revoke all" exists for
    // — even when Settings is open INSIDE a private window (it lists the
    // stored, profile-level tier either way).
    test('the Settings revoke stays profile-wide, from a private window too', async () => {
      load();
      const normalHost = makeHost();
      const privateHost = makeHost();

      requestOn(privateSession, 'notifications', privateHost);
      await respond({ id: lastPrompt(privateHost).id, decision: 'allow', remember: true });
      await flush();
      requestOn(normalSession, 'notifications', normalHost);
      await respond({ id: lastPrompt(normalHost).id, decision: 'allow', remember: false });
      await flush();

      // No `{ scope: 'window' }` — this is webview-preload's settings call,
      // here made by a settings page hosted in the private window.
      expect(
        await ctx.ipcMain.handlers.get(IPC.PERMISSIONS_REVOKE)(
          { sender: { privatePartition: PARTITION } },
          ORIGIN,
          'notifications'
        )
      ).toBe(true);

      expect(await decisionsIn(PARTITION)).toEqual({});
      expect(await decisionsIn(null)).toEqual({});
      expectLifted(privateSession, privateHost);
      expectLifted(normalSession, normalHost);
    });

    // The scope marker says "this window"; it never says WHICH. A renderer
    // naming another scope in the payload must not be able to aim a revoke
    // at it — main resolves the partition from the sender, the same way
    // `permissions:get-for-origin` does.
    test('the partition comes from the sender, not from the renderer payload', async () => {
      load();
      const privateHost = makeHost();
      await embargo(privateSession, privateHost);

      expect(
        await ctx.ipcMain.handlers.get(IPC.PERMISSIONS_REVOKE)(
          { sender: { privatePartition: null } },
          ORIGIN,
          'notifications',
          { scope: 'window', privatePartition: PARTITION }
        )
      ).toBe(false);

      expect(await decisionsIn(PARTITION)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });
      expect(
        ctx.mod._getDismissCount(ORIGIN, 'notifications', { privatePartition: PARTITION })
      ).toBe(3);
      expectStillEmbargoed(privateSession, privateHost);
    });
  });

  // #364: the dismissal embargo is a decision like any other private-window
  // decision — partition-scoped, never persisted, gone when the window is.
  describe('dismissal embargo in a private window', () => {
    const ORIGIN = 'https://example.com';

    const dismissOn = async (session, host) => {
      host.send.mockClear();
      const callback = requestOn(session, 'notifications', host);
      const prompt = lastPrompt(host);
      if (!prompt) return false;
      await respond({ id: prompt.id, decision: 'dismiss' });
      await flush();
      expect(callback).toHaveBeenCalledWith(false);
      return true;
    };

    test('embargoes the partition only — not the store, not normal windows', async () => {
      load();
      const privateHost = makeHost();

      for (let i = 0; i < 3; i += 1)
        expect(await dismissOn(privateSession, privateHost)).toBe(true);

      // Denied silently inside the private window…
      privateHost.send.mockClear();
      const embargoed = requestOn(privateSession, 'notifications', privateHost);
      expect(embargoed).toHaveBeenCalledWith(false);
      expect(lastPrompt(privateHost)).toBeNull();
      expect(
        privateSession.checkHandler(null, 'notifications', ORIGIN, {
          requestingUrl: 'https://example.com/page',
        })
      ).toBe(false);

      // …and it is visible where it applies: an auto-block the user never
      // chose is only discoverable and liftable from that window's own
      // indicator popover (#365).
      expect(await decisionsIn(PARTITION)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });

      // …and nowhere else. Nothing in permissions.json, nothing in the
      // normal-window session tier, nothing in a normal window's chrome:
      // a normal window still prompts.
      const storeCtx = loadMainModule(require.resolve('./permissions-store'), { userDataDir });
      expect(storeCtx.mod.getAllDecisions()).toEqual({});
      expect(ctx.mod.getDecisionsForOrigin(ORIGIN)).toEqual({});
      expect(await decisionsIn(null)).toEqual({});
      const normalHost = makeHost();
      expect(requestOn(normalSession, 'notifications', normalHost)).not.toHaveBeenCalled();
      expect(lastPrompt(normalHost)).not.toBeNull();
      expect(
        normalSession.checkHandler(null, 'notifications', ORIGIN, {
          requestingUrl: 'https://example.com/page',
        })
      ).toBe(true);

      // The origin a private window prompted for stays out of the
      // persistent log, embargo line included (PRIVATE MODE GUARD).
      const lines = log.info.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(lines).toContain('embargoed notifications');
      expect(lines).not.toContain('example.com');
    });

    test('normal-window dismissals do not embargo the same origin in a private window', async () => {
      load();
      const normalHost = makeHost();
      for (let i = 0; i < 3; i += 1) expect(await dismissOn(normalSession, normalHost)).toBe(true);

      const privateHost = makeHost();
      const callback = requestOn(privateSession, 'notifications', privateHost);
      expect(callback).not.toHaveBeenCalled();
      expect(lastPrompt(privateHost)).not.toBeNull();
    });

    // #365: and the private window's chrome must not claim otherwise. The
    // embargo does not apply there — the site still prompts — so an
    // indicator and a "Blocked after repeated dismissals" row would describe
    // a block that is not in force, with a Remove that silently cleared the
    // normal profile's embargo instead.
    test('a normal-profile embargo is not painted into a private window', async () => {
      load();
      const normalHost = makeHost();
      for (let i = 0; i < 3; i += 1) expect(await dismissOn(normalSession, normalHost)).toBe(true);

      expect(await decisionsIn(null)).toEqual({
        notifications: { decision: 'deny', remembered: false, embargoed: true },
      });
      expect(await decisionsIn(PARTITION)).toEqual({});
    });

    test('closing the window drops the embargo and its dismissal counter', async () => {
      load();
      const host = makeHost();
      for (let i = 0; i < 3; i += 1) expect(await dismissOn(privateSession, host)).toBe(true);

      expect(ctx.mod.clearPrivateDecisions(PARTITION)).toBe(true);
      expect(
        ctx.mod._getDismissCount(ORIGIN, 'notifications', { privatePartition: PARTITION })
      ).toBe(0);

      // A fresh private window on that partition asks again, and is a full
      // three dismissals away from the next embargo.
      expect(await dismissOn(privateSession, host)).toBe(true);
      const again = requestOn(privateSession, 'notifications', host);
      expect(again).not.toHaveBeenCalled();
      expect(lastPrompt(host)).not.toBeNull();
    });
  });

  // #365: the popover describes what applies in THIS window. A private-window
  // answer wins over the profile store inside that window (the same way
  // getEffectiveDecision resolves it), so that is what its chrome lists —
  // while the normal window keeps showing the stored decision.
  test('a private-window decision is what that window lists, not the stored one', async () => {
    load();
    const host = makeHost();

    // Blocked inside the private window first, then allowed and remembered
    // in a normal one — the order getEffectiveDecision's precedence exists
    // for (a later profile-level allow must not override the answer the user
    // gave in a still-open private window).
    requestOn(privateSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: true });
    await flush();

    requestOn(normalSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'allow', remember: true });
    await flush();

    expect(await decisionsIn(null)).toEqual({
      notifications: { decision: 'allow', remembered: true },
    });
    expect(await decisionsIn(PARTITION)).toEqual({
      notifications: { decision: 'deny', remembered: false },
    });
  });

  test('clearPrivateDecisions drops the window decisions (close semantics)', async () => {
    load();
    const host = makeHost();
    requestOn(privateSession, 'notifications', host);
    await respond({ id: lastPrompt(host).id, decision: 'deny', remember: true });
    await flush();

    // Denied silently while the window lives…
    host.send.mockClear();
    const denied = requestOn(privateSession, 'notifications', host);
    expect(denied).toHaveBeenCalledWith(false);
    expect(host.send).not.toHaveBeenCalled();

    // …and forgotten once the window closes.
    expect(ctx.mod.clearPrivateDecisions(PARTITION)).toBe(true);
    const again = requestOn(privateSession, 'notifications', host);
    expect(again).not.toHaveBeenCalled();
    expect(lastPrompt(host)).not.toBeNull();
  });
});

// #406: a link to an external protocol (magnet:, mailto:, …) arrives as an
// `openExternal` request carrying `externalURL`. It used to be denied with no
// prompt; it now goes through the same per-site prompt, keyed per scheme, and
// an allow hands the URL to shell.openExternal — never to Electron's callback.
// #473: the OS knows where the machine is whatever the route, so a Tor
// window refuses location outright: no prompt, and no profile allow applies.
describe('permissions-manager: a Tor window refuses location, and asks afresh', () => {
  let userDataDir;

  beforeEach(() => {
    userDataDir = createTempUserDataDir();
  });

  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  test('without a prompt, over a stored allow, in checks too', () => {
    // The profile allowed location for the site in a normal window.
    const profile = loadMainModule(require.resolve('./permissions-store'), { userDataDir }).mod;
    profile.setDecision('https://www.google.com', 'geolocation', 'allow');
    profile.setDecision('https://www.google.com', 'notifications', 'allow');
    const ctx = loadMainModule(require.resolve('./permissions-manager'), {
      userDataDir,
      electronOverrides: {
        systemPreferences: { askForMediaAccess: jest.fn(() => Promise.resolve(true)) },
      },
    });
    const torSession = makeFakeSession();
    const privateSession = makeFakeSession();
    ctx.mod.installPermissionHandlers(torSession, {
      privatePartition: 'private-tor-1',
      alwaysDenied: ['geolocation'],
      isolated: true,
    });
    ctx.mod.installPermissionHandlers(privateSession, { privatePartition: 'private-2' });
    ctx.mod.registerPermissionsIpc();
    const host = makeHost();
    const url = 'https://www.google.com/';

    const torCallback = jest.fn();
    torSession.requestHandler(makeGuest(url, host), 'geolocation', torCallback, {
      requestingUrl: url,
    });
    expect(torCallback).toHaveBeenCalledWith(false);
    expect(host.send).not.toHaveBeenCalled();
    expect(torSession.checkHandler(makeGuest(url, host), 'geolocation', url, {})).toBe(false);

    // A private window inherits the profile's allow, as before.
    const privateCallback = jest.fn();
    privateSession.requestHandler(makeGuest(url, host), 'geolocation', privateCallback, {
      requestingUrl: url,
    });
    expect(privateCallback).toHaveBeenCalledWith(true);

    // Other permissions in the Tor window ask, even one the profile allowed:
    // it takes none of the profile's saved decisions.
    const notifyHost = makeHost();
    const notifyCallback = jest.fn();
    torSession.requestHandler(makeGuest(url, notifyHost), 'notifications', notifyCallback, {
      requestingUrl: url,
    });
    expect(notifyCallback).not.toHaveBeenCalled();
    expect(notifyHost.send).toHaveBeenCalledWith(
      IPC.PERMISSIONS_PROMPT_REQUEST,
      expect.objectContaining({ permission: 'notifications' })
    );
  });
});

describe('permissions-manager: external protocols (#406)', () => {
  const PARTITION = 'private-ext-1';
  let userDataDir;
  let ctx;
  let normalSession;
  let privateSession;
  let shell;
  let log;
  let external;

  const load = () => {
    log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    shell = { openExternal: jest.fn(() => Promise.resolve()) };
    ctx = loadMainModule(require.resolve('./permissions-manager'), {
      userDataDir,
      electronOverrides: {
        shell,
        systemPreferences: { askForMediaAccess: jest.fn(() => Promise.resolve(true)) },
      },
      extraMocks: {
        [require.resolve('../logger')]: () => log,
        [require.resolve('../private/private-windows')]: () => ({
          getPartitionForWebContents: (webContents) => webContents?.privatePartition || null,
        }),
      },
    });
    // Same module registry as the manager, so gestures recorded here are the
    // ones it consumes.
    external = require('../external-protocol');
    normalSession = makeFakeSession();
    privateSession = makeFakeSession();
    ctx.mod.installPermissionHandlers(normalSession);
    ctx.mod.installPermissionHandlers(privateSession, { privatePartition: PARTITION });
    ctx.mod.registerPermissionsIpc();
    return ctx;
  };

  // A guest whose page just got a real click (unless `gesture: false`).
  const guestFor = (host, url = 'https://example.com/page', { gesture = true } = {}) => {
    const guest = makeGuest(url, host);
    external.trackUserGestures(guest);
    if (gesture) guest.emit('input-event', {}, { type: 'mouseDown' });
    return guest;
  };

  const clickGesture = (guest) => guest.emit('input-event', {}, { type: 'mouseDown' });

  // Issue an openExternal request the way Electron does for a link click.
  const openExternal = (
    session,
    guest,
    externalURL,
    { isMainFrame = true, requestingUrl = guest.getURL() } = {}
  ) => {
    const callback = jest.fn();
    session.requestHandler(guest, 'openExternal', callback, {
      externalURL,
      isMainFrame,
      requestingUrl,
    });
    return callback;
  };

  const prompts = (host) =>
    host.send.mock.calls.filter(([ch]) => ch === IPC.PERMISSIONS_PROMPT_REQUEST).map(([, p]) => p);

  const respond = async (response, from) => respondVia(ctx, response, from);

  const allLogs = () => log.info.mock.calls.map((args) => args.join(' ')).join('\n');

  beforeEach(() => {
    userDataDir = createTempUserDataDir();
    nextHostId = 1;
    allHosts.length = 0;
    nextGuestId = 100;
  });

  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  test('a magnet: link prompts, and Allow hands the URL to shell.openExternal', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    const url = 'magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&dn=file';

    const callback = openExternal(normalSession, guest, url);

    // Electron's own launch path is never used.
    expect(callback).toHaveBeenCalledWith(false);
    const [prompt] = prompts(host);
    expect(prompt).toMatchObject({
      origin: 'https://example.com',
      permission: 'openExternal',
      keys: ['external:magnet'],
      guestId: guest.id,
    });
    expect(shell.openExternal).not.toHaveBeenCalled();

    await respond({ id: prompt.id, decision: 'allow', remember: false });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledWith(url);
  });

  test('Block opens nothing', async () => {
    load();
    const host = makeHost();
    openExternal(normalSession, guestFor(host), 'mailto:someone@example.com');
    const [prompt] = prompts(host);
    expect(prompt.keys).toEqual(['external:mailto']);

    await respond({ id: prompt.id, decision: 'deny', remember: false });
    await flush();
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  test('a remembered allow opens without prompting; a remembered block stays silent', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    openExternal(normalSession, guest, 'mailto:first@example.com');
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });
    await flush();
    expect(ctx.ipcMain.handlers.get(IPC.PERMISSIONS_GET_ALL)()).toEqual({
      'https://example.com': { 'external:mailto': 'allow' },
    });

    clickGesture(guest);
    openExternal(normalSession, guest, 'mailto:second@example.com');
    await flush();
    expect(prompts(host)).toHaveLength(1);
    expect(shell.openExternal).toHaveBeenLastCalledWith('mailto:second@example.com');

    // …and a remembered block on another site.
    const other = guestFor(host, 'https://other.example/');
    openExternal(normalSession, other, 'mailto:x@example.com');
    await respond({ id: prompts(host)[1].id, decision: 'deny', remember: true });
    clickGesture(other);
    openExternal(normalSession, other, 'mailto:y@example.com');
    await flush();
    expect(prompts(host)).toHaveLength(2);
    expect(shell.openExternal).toHaveBeenCalledTimes(2);
  });

  // #473: a torrent client launched for magnet: connects outside Tor, so a
  // remembered allow from normal browsing must not launch it from a Tor
  // window unasked: on a link, or on a popup's external URL, which reaches
  // requestOpenExternal without the session's handler (webcontents-setup.js).
  test("a Tor window doesn't take a remembered allow from normal browsing", async () => {
    load();
    const torSession = makeFakeSession();
    ctx.mod.installPermissionHandlers(torSession, {
      privatePartition: 'private-tor-ext',
      isolated: true,
    });
    const host = makeHost();
    const url = 'magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a';
    openExternal(normalSession, guestFor(host), url);
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(1);

    const torGuest = guestFor(host);
    torGuest.privatePartition = 'private-tor-ext';
    openExternal(torSession, torGuest, url);
    await flush();
    expect(prompts(host)).toHaveLength(2);
    expect(shell.openExternal).toHaveBeenCalledTimes(1);

    // The popup path, straight to requestOpenExternal.
    const popupGuest = guestFor(host);
    ctx.mod.requestOpenExternal({
      webContents: popupGuest,
      url,
      isMainFrame: true,
      requestingUrl: popupGuest.getURL(),
      privatePartition: 'private-tor-ext',
    });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(1);

    // Nor does its indicator list the profile's decision as its own.
    expect(
      ctx.ipcMain.handlers.get(IPC.PERMISSIONS_GET_FOR_ORIGIN)(
        { sender: { privatePartition: 'private-tor-ext' } },
        'https://example.com'
      )
    ).toEqual({});
  });

  test('decisions are per scheme: allowing magnet: does not allow mailto:', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    openExternal(normalSession, guest, 'magnet:?xt=a');
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });

    clickGesture(guest);
    openExternal(normalSession, guest, 'mailto:a@b.c');
    expect(prompts(host)).toHaveLength(2);
    expect(prompts(host)[1].keys).toEqual(['external:mailto']);
  });

  test('blocked schemes never prompt and never reach shell.openExternal, even with an allow on file', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,x',
      'blob:https://example.com/x',
      'about:blank',
      'chrome://settings',
      'devtools://devtools',
      'view-source:https://example.com',
      'freedom://settings',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=x',
      'ms-officecmd:{}',
    ]) {
      clickGesture(guest);
      expect(openExternal(normalSession, guest, url)).toHaveBeenCalledWith(false);
    }
    // A hand-edited permissions.json cannot unlock one either: blocked
    // schemes have no key to look a decision up under.
    clickGesture(guest);
    openExternal(normalSession, guest, undefined);
    await flush();
    expect(prompts(host)).toHaveLength(0);
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(allLogs()).toContain('ms-msdt:<redacted> refused: blocked scheme');
  });

  test('no recent user input: no prompt, and no launch even with a remembered allow', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'https://example.com/', { gesture: false });

    openExternal(normalSession, guest, 'magnet:?xt=a');
    expect(prompts(host)).toHaveLength(0);
    expect(allLogs()).toContain('refused: no recent user input');

    // Allow it for real, then try again on load (no gesture).
    clickGesture(guest);
    openExternal(normalSession, guest, 'magnet:?xt=a');
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(1);

    openExternal(normalSession, guest, 'magnet:?xt=b');
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(1);
  });

  // Deliberate, and unlike Chrome: the click on a same-tab link is spent by
  // the navigation it caused, so an "open in app" landing page that launches
  // on load gets no prompt. The user clicks again on that page.
  test('a click on a same-tab link does not carry over to the page it opens', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'https://example.com/');

    guest.navigate('https://meet.example/join');
    openExternal(normalSession, guest, 'zoommtg:join?confno=1');
    expect(prompts(host)).toHaveLength(0);
    expect(allLogs()).toContain('refused: no recent user input');

    // A click on the landing page itself asks as usual.
    clickGesture(guest);
    openExternal(normalSession, guest, 'zoommtg:join?confno=1');
    expect(prompts(host)).toHaveLength(1);
  });

  test('one click buys one launch: a burst from a single gesture is cut to the first', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    openExternal(normalSession, guest, 'magnet:?xt=a');
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });
    await flush();

    clickGesture(guest);
    for (let i = 0; i < 5; i += 1) openExternal(normalSession, guest, `magnet:?xt=${i}`);
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(2);
  });

  // R1-M1: requests used to coalesce by origin + key, so a second magnet:
  // URL issued while the first prompt was up joined it, and one Allow
  // launched both. Like Chrome, a tab with an external-app prompt pending
  // gets no further external-protocol requests until it is answered.
  test('a second request while a prompt is pending is refused, and Allow launches only the first URL', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host);
    openExternal(normalSession, guest, 'magnet:?xt=first');
    expect(prompts(host)).toHaveLength(1);

    // Each with its own real click, same scheme and another one.
    clickGesture(guest);
    openExternal(normalSession, guest, 'magnet:?xt=second');
    clickGesture(guest);
    openExternal(normalSession, guest, 'mailto:a@b.c');
    expect(prompts(host)).toHaveLength(1);
    expect(allLogs()).toContain(
      'magnet:<redacted> from https://example.com refused: an external-app prompt is already pending for this tab'
    );
    expect(allLogs()).toContain(
      'mailto:<redacted> from https://example.com refused: an external-app prompt'
    );

    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: false });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledTimes(1);
    expect(shell.openExternal).toHaveBeenCalledWith('magnet:?xt=first');
    // Nothing was queued behind it either.
    expect(prompts(host)).toHaveLength(1);

    // Once answered, the tab can ask again.
    clickGesture(guest);
    openExternal(normalSession, guest, 'mailto:a@b.c');
    expect(prompts(host)).toHaveLength(2);
  });

  test('a pending prompt in one tab does not refuse requests from another tab', () => {
    load();
    const host = makeHost();
    const first = guestFor(host);
    const second = guestFor(host);
    openExternal(normalSession, first, 'magnet:?xt=a');
    openExternal(normalSession, second, 'magnet:?xt=b');
    expect(prompts(host).map((p) => p.guestId)).toEqual([first.id, second.id]);
  });

  // The shape Electron 44 really delivers for a cross-origin iframe that sets
  // `top.location = 'magnet:…'` after a click (probed for R1-M2; pinned end to
  // end in test-e2e/external-protocol.spec.js): the main frame navigates, but
  // the request is attributed to the initiating iframe.
  test('a cross-origin subframe cannot ask; a same-origin one can', () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'https://example.com/page');

    openExternal(normalSession, guest, 'magnet:?xt=a', {
      isMainFrame: false,
      requestingUrl: 'https://ads.example.net/frame',
    });
    expect(prompts(host)).toHaveLength(0);
    expect(allLogs()).toContain('refused: cross-origin subframe');

    clickGesture(guest);
    openExternal(normalSession, guest, 'magnet:?xt=a', {
      isMainFrame: false,
      requestingUrl: 'https://example.com/embed',
    });
    expect(prompts(host)).toHaveLength(1);
    expect(prompts(host)[0].origin).toBe('https://example.com');
  });

  test('internal pages cannot launch external apps', () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'file:///app/pages/home.html');
    openExternal(normalSession, guest, 'mailto:a@b.c');
    expect(prompts(host)).toHaveLength(0);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  test('private window: remember stays session-only, never persisted, never logged by origin', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'https://secret.example/page');
    guest.privatePartition = PARTITION;

    openExternal(privateSession, guest, 'mailto:hidden@secret.example');
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: true });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledWith('mailto:hidden@secret.example');
    expect(ctx.ipcMain.handlers.get(IPC.PERMISSIONS_GET_ALL)()).toEqual({});

    // Honoured again inside the private window…
    clickGesture(guest);
    openExternal(privateSession, guest, 'mailto:again@secret.example');
    await flush();
    expect(prompts(host)).toHaveLength(1);
    expect(shell.openExternal).toHaveBeenCalledTimes(2);

    // …but not in a normal window.
    const normalGuest = guestFor(host, 'https://secret.example/page');
    openExternal(normalSession, normalGuest, 'mailto:x@secret.example');
    expect(prompts(host)).toHaveLength(2);

    // The private window's origin and the mail address never reach the log.
    const privateLines = log.info.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('<private>'));
    expect(privateLines.length).toBeGreaterThan(0);
    expect(allLogs()).not.toContain('hidden@secret.example');
    expect(allLogs()).not.toContain('again@secret.example');
  });

  test('the prompt names the OS handler when one is registered', () => {
    load();
    ctx.app.getApplicationNameForProtocol = jest.fn(() => 'Transmission');
    const host = makeHost();
    openExternal(normalSession, guestFor(host), 'magnet:?xt=a');
    expect(ctx.app.getApplicationNameForProtocol).toHaveBeenCalledWith('magnet:');
    expect(prompts(host)[0].appName).toBe('Transmission');
  });

  test('requestOpenExternal (the window-open route) applies the same gates', async () => {
    load();
    const host = makeHost();
    const guest = guestFor(host, 'https://example.com/page');

    // A `target="_blank"` link inside a third-party frame: referrer is the frame.
    expect(
      ctx.mod.requestOpenExternal({
        webContents: guest,
        url: 'magnet:?xt=a',
        isMainFrame: false,
        requestingUrl: 'https://ads.example.net/',
      })
    ).toBe(false);

    clickGesture(guest);
    expect(
      ctx.mod.requestOpenExternal({
        webContents: guest,
        url: 'ms-msdt:/id x',
        isMainFrame: false,
        requestingUrl: 'https://example.com/',
      })
    ).toBe(false);

    expect(
      ctx.mod.requestOpenExternal({
        webContents: guest,
        url: 'mailto:a@b.c',
        isMainFrame: false,
        requestingUrl: 'https://example.com/',
      })
    ).toBe(true);
    await respond({ id: prompts(host)[0].id, decision: 'allow', remember: false });
    await flush();
    expect(shell.openExternal).toHaveBeenCalledWith('mailto:a@b.c');
  });

  test('the check path never reports openExternal as granted', () => {
    load();
    expect(
      normalSession.checkHandler(null, 'openExternal', 'https://example.com', {
        requestingUrl: 'https://example.com/',
      })
    ).toBe(false);
  });
});

'use strict';

const { EventEmitter } = require('events');
const { WebContentsPageAdapter, AUTOMATION_WORLD_ID } = require('./web-contents-page-adapter');
const { ERROR_CODES } = require('../contract/errors');

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.url = 'https://example.test/';
    this.title = 'Fixture';
    this.destroyed = false;
    this.loading = false;
    this.executeJavaScriptInIsolatedWorld = jest.fn();
    this.insertText = jest.fn(async () => {});
    this.focus = jest.fn();
    this.sendInputEvent = jest.fn();
    this.capturePage = jest.fn(async () => ({ toPNG: () => Buffer.from('png') }));
    this.stop = jest.fn();
    this.debugger = {
      attach: jest.fn(),
      detach: jest.fn(),
      isAttached: jest.fn(() => false),
      sendCommand: jest.fn(),
    };
  }

  async loadURL(url) {
    this.loading = true;
    this.emit('did-start-navigation', {}, url, false, true);
    this.url = url;
    this.loading = false;
    this.emit('did-navigate', {}, url);
  }

  getURL() {
    return this.url;
  }

  getTitle() {
    return this.title;
  }

  isLoading() {
    return this.loading;
  }

  isDestroyed() {
    return this.destroyed;
  }
}

function snapshotResult() {
  return {
    url: 'https://example.test/',
    title: 'Fixture',
    text: 'Submit Name',
    truncated: false,
    frames: [
      {
        frameId: 'frame_main',
        parentFrameId: null,
        depth: 0,
        name: '',
        url: 'https://example.test/',
        accessible: true,
      },
    ],
    elements: [
      {
        ref: 'ref_test_0',
        frameId: 'frame_main',
        role: 'button',
        name: 'Submit',
        tag: 'button',
        disabled: false,
        focused: false,
        editable: false,
        effect: 'form_submission',
      },
    ],
  };
}

describe('WebContentsPageAdapter', () => {
  test('does not reuse a continuation across tabs with identical navigation counters', async () => {
    const firstPage = new FakeWebContents();
    firstPage.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult());
    const first = new WebContentsPageAdapter(firstPage);
    const secondPage = new FakeWebContents();
    const second = new WebContentsPageAdapter(secondPage);
    const observed = await first.snapshot();
    expect(first.getState().navigationId).toBe(second.getState().navigationId);
    await expect(
      second.snapshot({
        textOffset: 12000,
        navigationId: observed.navigationId,
        documentId: observed.documentId,
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.STALE_ELEMENT_REFERENCE });
    expect(secondPage.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });

  test('rejects snapshot continuation from a different document before collecting the page', async () => {
    const webContents = new FakeWebContents();
    const adapter = new WebContentsPageAdapter(webContents);
    webContents.emit('did-start-navigation', {}, 'https://example.test/next', false, true);
    await expect(adapter.snapshot({ textOffset: 12000, navigationId: 0 })).rejects.toMatchObject({
      code: ERROR_CODES.STALE_ELEMENT_REFERENCE,
    });
    expect(webContents.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  });

  test('viewport references cannot become broad click or keyboard targets', async () => {
    const webContents = new FakeWebContents();
    const result = snapshotResult();
    result.frames[0].viewport = { ref: 'ref_viewport' };
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(result);
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    for (const action of [() => adapter.click('ref_viewport'), () => adapter.press('ref_viewport', 'Enter'),
      () => adapter.inspectAction('ref_viewport', { operation: 'browser_click' })]) {
      await expect(action()).rejects.toMatchObject({ code: ERROR_CODES.CAPABILITY_UNAVAILABLE });
    }
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test('never dispatches a wheel when focus invalidates the observed reference', async () => {
    const webContents = new FakeWebContents();
    const snapshot = snapshotResult();
    snapshot.frames[0].viewport = { ref: 'ref_viewport' };
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ ok: true, painted: true, age: 100 })
      .mockResolvedValueOnce({ ok: true, point: { x: 0, y: 0 }, scroll: { y: 0 } })
      .mockResolvedValueOnce({ ok: false, reason: 'changed' });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    await expect(adapter.scroll('ref_viewport', { direction: 'down' })).rejects.toMatchObject({ code: ERROR_CODES.STALE_ELEMENT_REFERENCE });
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test('does not inject a wheel at a boundary', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true, painted: true, age: 100 })
      .mockResolvedValueOnce({ ok: true, boundary: true, scroll: { x: 0, y: 0 } });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    await expect(adapter.scroll('ref_test_0', { direction: 'up' })).resolves.toMatchObject({ moved: false, outcome: 'boundary' });
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
    expect(webContents.focus).not.toHaveBeenCalled();
  });

  test.each(['type', 'press'])('%s rejects navigation during target preparation before native input', async (action) => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult())
      .mockImplementationOnce(async () => {
        webContents.emit('did-start-navigation', {}, 'https://other.test/', false, true);
        return { ok: true };
      });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    await expect(action === 'type' ? adapter.type('ref_test_0', 'private fixture text') : adapter.press('ref_test_0', 'Enter'))
      .rejects.toMatchObject({ code: ERROR_CODES.STALE_ELEMENT_REFERENCE });
    expect(webContents.insertText).not.toHaveBeenCalled();
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test.each(['type', 'press'])('%s rejects redirected focus without sending input', async action => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'not_interactable' });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    await expect(action === 'type' ? adapter.type('ref_test_0', 'fixture text') : adapter.press('ref_test_0', 'Enter'))
      .rejects.toMatchObject({ code: ERROR_CODES.ELEMENT_NOT_INTERACTABLE });
    expect(webContents.insertText).not.toHaveBeenCalled();
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test('creates public references without leaking selectors', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult());
    const adapter = new WebContentsPageAdapter(webContents, {
      kind: 'desktop',
      referenceIdFactory: () => 'ref_test',
    });

    const snapshot = await adapter.snapshot();
    expect(snapshot.elements).toEqual([
      {
        ref: 'ref_test_0',
        frameId: 'frame_main',
        role: 'button',
        name: 'Submit',
        tag: 'button',
        disabled: false,
        focused: false,
        editable: false,
        effect: 'form_submission',
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(/selector|fingerprint|webContents/);
    expect(webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(
      AUTOMATION_WORLD_ID,
      [expect.objectContaining({ url: 'freedom://automation' })],
      false
    );
  });

  test('clicks and types only through references from the current navigation', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true, point: { x: 20, y: 30 } })
      .mockResolvedValueOnce({ ok: true, point: { x: 20, y: 30 } })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, seen: ['mousedown', 'mouseup'], focused: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.click('ref_test_0')).resolves.toEqual({
      clicked: true,
      ref: 'ref_test_0',
    });
    expect(webContents.focus).not.toHaveBeenCalled();
    expect(webContents.sendInputEvent.mock.calls).toEqual([
      [{ type: 'mouseMove', x: 20, y: 30 }],
      [{ type: 'mouseDown', x: 20, y: 30, button: 'left', clickCount: 1 }],
      [{ type: 'mouseUp', x: 20, y: 30, button: 'left', clickCount: 1 }],
    ]);
    await expect(adapter.type('ref_test_0', 'hello')).resolves.toEqual({
      typed: true,
      ref: 'ref_test_0',
      characters: 5,
    });
    expect(webContents.insertText).toHaveBeenCalledWith('hello');
    const typeCode = webContents.executeJavaScriptInIsolatedWorld.mock.calls[6][1][0].code;
    expect(typeCode).toContain('const inspectReferencedElement');
  });

  test('reserves declarative file links for the controlled download action', async () => {
    const webContents = new FakeWebContents();
    const downloadSnapshot = snapshotResult();
    downloadSnapshot.elements[0] = {
      ...downloadSnapshot.elements[0],
      role: 'link',
      tag: 'a',
      effect: 'file_download',
    };
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(downloadSnapshot)
      .mockResolvedValueOnce({ ok: true, effect: 'file_download', label: 'Download report' })
      .mockResolvedValueOnce({ ok: true, point: { x: 20, y: 30 } })
      .mockResolvedValueOnce({ ok: true, point: { x: 20, y: 30 } });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.CAPABILITY_UNAVAILABLE,
    });
    await expect(adapter.download('ref_test_0')).resolves.toEqual({
      clicked: true,
      ref: 'ref_test_0',
    });
    expect(webContents.sendInputEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mouseUp', button: 'left' })
    );
  });

  test('attaches one selected file to the exact snapshotted file input through Chromium', async () => {
    const webContents = new FakeWebContents();
    const uploadSnapshot = snapshotResult();
    uploadSnapshot.elements[0] = {
      ...uploadSnapshot.elements[0],
      name: 'Résumé',
      tag: 'input',
      effect: 'file_upload',
      accept: '.pdf',
      multiple: false,
    };
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(uploadSnapshot)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        ok: true,
        filename: 'résumé.pdf',
        bytes: 4096,
        mimeType: 'application/pdf',
        fileCount: 1,
      })
      .mockResolvedValueOnce({ ok: true });
    webContents.debugger.sendCommand.mockImplementation(async (command) => {
      if (command === 'DOM.performSearch') return { searchId: 'search_upload', resultCount: 1 };
      if (command === 'DOM.getSearchResults') return { nodeIds: [42] };
      return {};
    });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.CAPABILITY_UNAVAILABLE,
    });
    await expect(adapter.upload('ref_test_0', '/private/path/résumé.pdf')).resolves.toEqual({
      attached: true,
      ref: 'ref_test_0',
      filename: 'résumé.pdf',
      bytes: 4096,
      mimeType: 'application/pdf',
      fileCount: 1,
    });
    expect(webContents.debugger.sendCommand).toHaveBeenCalledWith('DOM.setFileInputFiles', {
      nodeId: 42,
      files: ['/private/path/résumé.pdf'],
    });
    expect(webContents.debugger.detach).toHaveBeenCalledTimes(1);
  });

  test('revalidates native form-submission semantics without dispatching input', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({
        ok: true,
        effect: 'form_submission',
        label: 'Submit registration',
        navigationTarget: 'https://example.test/submit',
        formPayloadFingerprint: 'payload_hash',
      });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.inspectAction('ref_test_0')).resolves.toEqual({
      effect: 'form_submission',
      label: 'Submit registration',
      navigationTarget: 'https://example.test/submit',
      formPayloadFingerprint: 'payload_hash',
    });
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
    expect(webContents.insertText).not.toHaveBeenCalled();
    expect(webContents.executeJavaScriptInIsolatedWorld.mock.calls[1][2]).toBe(false);
    const inspectionCode = webContents.executeJavaScriptInIsolatedWorld.mock.calls[1][1][0].code;
    expect(inspectionCode).toContain('new formWindow.FormData');
    expect(inspectionCode).toContain('crypto.subtle.digest');
  });

  test('inspects a press target without granting focus or user activation', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({
        ok: true,
        effect: 'form_submission',
        label: 'Submit registration',
        navigationTarget: 'https://example.test/submit',
        formPayloadFingerprint: 'payload_hash',
      });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(
      adapter.inspectAction('ref_test_0', { operation: 'browser_press', key: 'Enter' })
    ).resolves.toEqual({
      effect: 'form_submission',
      label: 'Submit registration',
      navigationTarget: 'https://example.test/submit',
      formPayloadFingerprint: 'payload_hash',
    });
    expect(webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(2);
    expect(webContents.executeJavaScriptInIsolatedWorld.mock.calls[1][2]).toBe(false);
    expect(webContents.executeJavaScriptInIsolatedWorld.mock.calls[1][1][0].code).not.toContain('element.focus()');
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test('describes type and select targets without dispatching their actions', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true, label: 'Contact email' })
      .mockResolvedValueOnce({ ok: true, label: 'Deployment region' });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(
      adapter.inspectAction('ref_test_0', { operation: 'browser_type' })
    ).resolves.toEqual({ label: 'Contact email' });
    await expect(
      adapter.inspectAction('ref_test_0', { operation: 'browser_select' })
    ).resolves.toEqual({ label: 'Deployment region' });
    expect(webContents.insertText).not.toHaveBeenCalled();
    expect(webContents.sendInputEvent).not.toHaveBeenCalled();
  });

  test('selects a snapshot option and presses bounded keys through trusted input', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true, trusted: false })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.select('ref_test_0', 'eu-west')).resolves.toEqual({
      selected: true,
      ref: 'ref_test_0',
      value: 'eu-west',
      trusted: false,
    });
    await expect(adapter.press('ref_test_0', 'Enter')).resolves.toEqual({
      pressed: true,
      ref: 'ref_test_0',
      key: 'Enter',
    });
    expect(webContents.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'Enter' }],
      [{ type: 'char', keyCode: 'Enter' }],
      [{ type: 'keyUp', keyCode: 'Enter' }],
    ]);
  });

  // sendInputEvent() only queues the input; an observation right after the
  // call can run before the page handled it (#1347). A press or click returns
  // once the gesture's last event has reached the page.
  describe('waits for trusted input to reach the page', () => {
    const probeCalls = (webContents) =>
      webContents.executeJavaScriptInIsolatedWorld.mock.calls
        .map(([, [{ code }]]) => code)
        .filter((code) => code.includes('__FREEDOM_AUTOMATION_INPUT_PROBE__'))
        .map((code) => code.match(/\("ref_test_0","(arm|read|disarm)"/)?.[1]);

    // Answers the probe with `reads` in turn and everything else with `ok`.
    function scriptedPage(reads, other = () => ({ ok: true })) {
      const webContents = new FakeWebContents();
      let snapshotTaken = false;
      const queue = [...reads];
      webContents.executeJavaScriptInIsolatedWorld.mockImplementation(async (_world, [{ code }]) => {
        if (!snapshotTaken) {
          snapshotTaken = true;
          return snapshotResult();
        }
        if (code.includes('__FREEDOM_AUTOMATION_INPUT_PROBE__')) {
          if (/,"read",/.test(code)) {
            const next = queue.shift();
            if (typeof next === 'function') return next();
            return next;
          }
          return { ok: true };
        }
        return other(code);
      });
      return webContents;
    }

    async function adapterFor(webContents) {
      const adapter = new WebContentsPageAdapter(webContents, {
        referenceIdFactory: () => 'ref_test',
      });
      await adapter.snapshot();
      return adapter;
    }

    test('a press returns only after its keyup was dispatched', async () => {
      const webContents = scriptedPage([
        { ok: true, seen: [], focused: true },
        { ok: true, seen: ['keydown'], focused: true },
        { ok: true, seen: ['keydown', 'keyup'], focused: true },
        { ok: true, seen: ['keydown', 'keyup'], focused: true },
      ]);
      const adapter = await adapterFor(webContents);

      await expect(adapter.press('ref_test_0', 'Enter')).resolves.toEqual({
        pressed: true,
        ref: 'ref_test_0',
        key: 'Enter',
      });
      expect(probeCalls(webContents)).toEqual(['arm', 'read', 'read', 'read', 'disarm']);
      // Armed before the first key event was sent.
      const armOrder = webContents.executeJavaScriptInIsolatedWorld.mock.invocationCallOrder.find(
        (_order, index) =>
          /,"arm",/.test(webContents.executeJavaScriptInIsolatedWorld.mock.calls[index][1][0].code)
      );
      expect(armOrder).toBeLessThan(webContents.sendInputEvent.mock.invocationCallOrder[0]);
      expect(webContents.sendInputEvent.mock.calls).toEqual([
        [{ type: 'keyDown', keyCode: 'Enter' }],
        [{ type: 'char', keyCode: 'Enter' }],
        [{ type: 'keyUp', keyCode: 'Enter' }],
      ]);
    });

    test('a click returns only after its mouseup was dispatched', async () => {
      const webContents = scriptedPage(
        [
          { ok: true, seen: [], focused: false },
          { ok: true, seen: ['mousedown'], focused: true },
          { ok: true, seen: ['mousedown', 'mouseup'], focused: true },
        ],
        () => ({ ok: true, point: { x: 20, y: 30 } })
      );
      const adapter = await adapterFor(webContents);

      await expect(adapter.click('ref_test_0')).resolves.toEqual({
        clicked: true,
        ref: 'ref_test_0',
      });
      expect(probeCalls(webContents)).toEqual(['arm', 'read', 'read', 'read', 'disarm']);
    });

    test('a key whose keydown moved focus away does not wait for a keyup it cannot see', async () => {
      const webContents = scriptedPage([{ ok: true, seen: ['keydown'], focused: false }]);
      const adapter = await adapterFor(webContents);

      await expect(adapter.press('ref_test_0', 'Tab')).resolves.toMatchObject({ pressed: true });
      expect(probeCalls(webContents)).toEqual(['arm', 'read', 'disarm']);
    });

    test('stops waiting when the key navigates the page, without failing the sent press', async () => {
      const webContents = scriptedPage([
        () => {
          webContents.emit('did-start-navigation', {}, 'https://example.test/next', false, true);
          return { ok: true, seen: ['keydown'], focused: true };
        },
      ]);
      const adapter = await adapterFor(webContents);

      await expect(adapter.press('ref_test_0', 'Enter')).resolves.toMatchObject({ pressed: true });
      expect(probeCalls(webContents)).toEqual(['arm', 'read', 'disarm']);
    });

    test('does not fail or resend a press when the probe cannot be read', async () => {
      const webContents = scriptedPage([
        () => Promise.reject(new Error('dialog opened')),
      ]);
      const adapter = await adapterFor(webContents);

      await expect(adapter.press('ref_test_0', 'Enter')).resolves.toMatchObject({ pressed: true });
      expect(webContents.sendInputEvent).toHaveBeenCalledTimes(3);
    });

    // The wait is bounded on the monotonic clock: a wall clock stepping back
    // an hour mid-press must not stretch it past INPUT_DELIVERY_LIMIT_MS.
    test('a backwards wall-clock step does not extend the wait', async () => {
      const realNow = Date.now.bind(Date);
      let skew = 0;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() - skew);
      try {
        const webContents = scriptedPage(
          Array.from({ length: 1_000 }, () => () => {
            skew = 60 * 60 * 1000;
            return { ok: true, seen: ['keydown'], focused: true };
          })
        );
        const adapter = await adapterFor(webContents);

        const started = performance.now();
        await expect(adapter.press('ref_test_0', 'Enter')).resolves.toMatchObject({
          pressed: true,
        });
        const elapsed = performance.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(1_900);
        expect(elapsed).toBeLessThan(4_000);
        expect(probeCalls(webContents).at(-1)).toBe('disarm');
      } finally {
        nowSpy.mockRestore();
      }
    }, 10_000);

    test('still sends the input when the probe cannot be armed', async () => {
      const webContents = new FakeWebContents();
      webContents.executeJavaScriptInIsolatedWorld
        .mockResolvedValueOnce(snapshotResult())
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, reason: 'changed' });
      const adapter = await adapterFor(webContents);

      await expect(adapter.press('ref_test_0', 'Enter')).resolves.toMatchObject({ pressed: true });
      expect(probeCalls(webContents)).toEqual(['arm']);
      expect(webContents.sendInputEvent).toHaveBeenCalledTimes(3);
    });
  });

  test('revalidates click targets after moving the trusted pointer', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: true, point: { x: 20, y: 30 } })
      .mockResolvedValueOnce({ ok: false, reason: 'not_interactable' });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
    });
    expect(webContents.sendInputEvent.mock.calls).toEqual([[{ type: 'mouseMove', x: 20, y: 30 }]]);
  });

  test('fails closed when navigation makes a reference stale', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult());
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();
    await adapter.navigate('https://next.example.test/');

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.STALE_ELEMENT_REFERENCE,
      retryable: true,
      suggestedAction: 'Take a new snapshot',
    });
    expect(webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(1);
  });

  test('invalidates references when a child frame navigates', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult());
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    webContents.emit('did-start-navigation', {}, 'https://frame.example.test/', false, false);

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.STALE_ELEMENT_REFERENCE,
    });
    expect(adapter.getState()).toMatchObject({ navigationId: 1, loading: false });
  });

  test('maps page changes and unavailable elements to typed errors', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(snapshotResult())
      .mockResolvedValueOnce({ ok: false, reason: 'changed' })
      .mockResolvedValueOnce({ ok: false, reason: 'not_interactable' });
    const adapter = new WebContentsPageAdapter(webContents, {
      referenceIdFactory: () => 'ref_test',
    });
    await adapter.snapshot();

    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.STALE_ELEMENT_REFERENCE,
    });
    await expect(adapter.click('ref_test_0')).rejects.toMatchObject({
      code: ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
    });
  });

  test('captures PNG screenshots and stops page loading', async () => {
    const webContents = new FakeWebContents();
    const adapter = new WebContentsPageAdapter(webContents);
    await expect(adapter.screenshot()).resolves.toEqual({
      mediaType: 'image/png',
      base64: Buffer.from('png').toString('base64'),
    });
    await expect(adapter.stopLoading()).resolves.toEqual({ stopped: true, cancelledWaits: 0 });
    expect(webContents.stop).toHaveBeenCalledTimes(1);
  });

  test('waits for declarative page conditions and reports timeouts', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const adapter = new WebContentsPageAdapter(webContents);

    await expect(
      adapter.wait({ condition: 'text', text: 'Ready', timeoutMs: 1_000 })
    ).resolves.toMatchObject({ matched: true, condition: 'text' });
    await expect(
      adapter.wait({ condition: 'navigation', sinceNavigationId: 0, timeoutMs: 5 })
    ).rejects.toMatchObject({ code: ERROR_CODES.WAIT_TIMEOUT, retryable: true });
  });

  test('retries text waits when navigation destroys the execution context', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld
      .mockImplementationOnce(async () => {
        webContents.loading = true;
        webContents.emit('did-start-navigation', {}, 'https://next.example.test/', false, true);
        webContents.url = 'https://next.example.test/';
        webContents.loading = false;
        webContents.emit('did-navigate', {}, 'https://next.example.test/');
        throw new Error('Execution context was destroyed');
      })
      .mockResolvedValueOnce(true);
    const adapter = new WebContentsPageAdapter(webContents);

    await expect(
      adapter.wait({ condition: 'text', text: 'Ready', timeoutMs: 1_000 })
    ).resolves.toMatchObject({ matched: true, condition: 'text', navigationId: 1 });
  });

  test('element waits reject navigation even if the old context reports a match', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult())
      .mockImplementationOnce(async () => {
        webContents.emit('did-start-navigation', {}, 'https://example.test/new', false, true);
        return { ok: true, matched: true };
      });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    await expect(adapter.wait({ condition: 'element', ref: 'ref_test_0', state: 'enabled', timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: ERROR_CODES.STALE_ELEMENT_REFERENCE });
  });

  test('stop-loading cancels pending element-state waits', async () => {
    const webContents = new FakeWebContents();
    webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(snapshotResult())
      .mockResolvedValue({ ok: true, matched: false });
    const adapter = new WebContentsPageAdapter(webContents);
    await adapter.snapshot();
    const pending = adapter.wait({ condition: 'element', ref: 'ref_test_0', state: 'enabled', timeoutMs: 1000 });
    await expect(adapter.stopLoading()).resolves.toMatchObject({ cancelledWaits: 1 });
    await expect(pending).rejects.toMatchObject({ code: ERROR_CODES.USER_CANCELLED });
  });

  test('stop-loading cancels active waits', async () => {
    const webContents = new FakeWebContents();
    const adapter = new WebContentsPageAdapter(webContents);
    const pending = adapter.wait({
      condition: 'navigation',
      sinceNavigationId: 0,
      timeoutMs: 1_000,
    });

    await expect(adapter.stopLoading()).resolves.toEqual({ stopped: true, cancelledWaits: 1 });
    await expect(pending).rejects.toMatchObject({ code: ERROR_CODES.USER_CANCELLED });
  });
});

test('Markdown observations use the registered guest session and refuse a document change during discovery', async () => {
  const page = new FakeWebContents();
  page.session = { fetch: jest.fn(async () => new Response('# Fixture', { headers: { 'content-type': 'text/markdown' } })) };
  const adapter = new WebContentsPageAdapter(page);
  page.executeJavaScriptInIsolatedWorld.mockResolvedValue({ alternate: ['/fixture.md'] });
  expect(await adapter.readMarkdown()).toMatchObject({ available: true, url: 'https://example.test/fixture.md' });
  expect(page.session.fetch).toHaveBeenCalledTimes(1);
  page.session.fetch.mockClear();
  page.executeJavaScriptInIsolatedWorld.mockImplementation(async () => {
    page.emit('did-start-navigation', {}, 'https://elsewhere.test/', false, true);
    return { alternate: ['/secret.md'] };
  });
  await expect(adapter.readMarkdown()).rejects.toMatchObject({ code: ERROR_CODES.STALE_ELEMENT_REFERENCE });
  expect(page.session.fetch).not.toHaveBeenCalled();
  adapter.dispose();
});

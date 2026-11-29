jest.mock('./logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// radicle-embedded.js: main's routes to the freedom-radicled service node
// (freedom-core design 0008, "Main's side"; the radicled step-5 plan's B7,
// B9, B11 and B14), over a service node whose calls each test scripts:
// - the routes: identity and status collected and kept under 4 KiB,
//   callScoped, callStream and callBlob the service backend's
//   (radicle/radicle-service-backend.js), isStarted the node's generation;
// - the network operations (`rad.connect_seeds`, `rad.clone`), with each
//   progress event parsed, and one that isn't JSON logged, redacted in a
//   private window, and dropped;
// - the writes (`rad.write`, `rad.unseed`), each on the generation picked
//   when it is called;
// - the import: the manager's (setServiceImport), or a plain refusal.
describe('radicle-embedded on the freedom-radicled service', () => {
  let embedded;
  // The logger and the log context the module loaded with.
  let embeddedLog;
  let privateLog;
  let reads;
  let generation;

  /** A JSON read's answer from the service node: its head and body. */
  const answer = (value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return {
      result: { content_type: 'application/json', bytes: bytes.length, body: true },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  };

  /** A service node whose `rad.read` answers `{ op, args }`'s JSON. */
  const node = {
    get generation() {
      return generation;
    },
    read: jest.fn(async (op, args) => {
      reads.push({ op, args });
      return answer({ op, args });
    }),
    streamStats: () => ({ outstanding: 0, ringBytes: 0, bodies: 0, outbox: 0 }),
  };

  beforeEach(() => {
    reads = [];
    generation = 1;
    jest.isolateModules(() => {
      embedded = require('./radicle-embedded');
      embeddedLog = require('./logger');
      privateLog = require('./private/private-log-context');
    });
    embedded.setServiceNodeSource(() => node);
  });

  afterEach(() => {
    jest.resetModules();
  });

  test('its exports are the routes to the service node, and nothing else', () => {
    expect(Object.keys(embedded).sort()).toEqual(
      [
        'setServiceNodeSource',
        'setServiceImport',
        'callStream',
        'callBlob',
        'callScoped',
        'collectionBudget',
        'streamStats',
        'isStarted',
        'connectSeeds',
        'cloneRepo',
        'cloneRepoWithProgress',
        'cancelClone',
        'unseedRepo',
        'createIssue',
        'commentIssue',
        'editIssueState',
        'commentPatch',
        'importRepo',
        'identity',
        'status',
      ].sort()
    );
  });

  test.each([
    ['identity', 'identity'],
    ['status', 'status'],
  ])('%s is a collected read of %s, kept under 4 KiB', async (name, op) => {
    await expect(embedded[name]()).resolves.toEqual({ op, args: {} });
    expect(reads).toEqual([{ op, args: {} }]);
    expect(embedded.collectionBudget()).toEqual({ held: 0, limit: 16 * 1024 * 1024 });
  });

  test('identity and status of 4 KiB or more are too_large to keep', async () => {
    node.read.mockImplementationOnce(async () =>
      answer({ op: 'identity', alias: 'x'.repeat(4096) })
    );
    await expect(embedded.identity()).rejects.toMatchObject({ code: 'too_large' });
    expect(embedded.collectionBudget().held).toBe(0);
  });

  test("callScoped and callStream are the service backend's", async () => {
    await expect(embedded.callScoped('node_info', {}, async (value) => value.op)).resolves.toBe(
      'node_info'
    );
    // The value is used in its scope, not handed out of it.
    await expect(
      embedded.callScoped('list_repos', {}, async (value) => value)
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    const { head, body } = await embedded.callStream('commit', { rid: 'rad:z1', revision: 'a' });
    expect(head).toEqual({ content_type: 'application/json', bytes: expect.any(Number) });
    expect(JSON.parse(await new Response(body).text())).toEqual({
      op: 'commit',
      args: { rid: 'rad:z1', revision: 'a' },
    });
    expect(embedded.streamStats()).toEqual({ streams: 0, buffered: 0 });
  });

  test("callBlob is the service backend's rad.blob: its head checked, its body the bytes", async () => {
    const OID = 'f'.repeat(40);
    const params = {
      rid: 'rad:z1',
      revision: 'a'.repeat(40),
      path: 'logo.png',
      range: { start: 1, end: 3 },
      head_only: false,
    };
    node.blob = jest.fn(async () => ({
      result: { oid: OID, size: 10, range: { start: 1, end: 3 }, body: true },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('abc'));
          controller.close();
        },
      }),
    }));
    try {
      const { head, body } = await embedded.callBlob(params, { admitted: true });
      expect(node.blob).toHaveBeenCalledWith(params, { signal: null });
      expect(head).toEqual({ oid: OID, size: 10, range: { start: 1, end: 3 }, length: 3 });
      expect(await new Response(body).text()).toBe('abc');
      expect(reads).toEqual([]);
    } finally {
      delete node.blob;
    }
  });

  // The import (plan B14): radicle-manager.js's, which runs the one-shot
  // import process; today's arguments and result.
  test("importRepo is the manager's import, with today's arguments and result; with none, a plain refusal", async () => {
    // No manager has named one: refused, and nothing runs.
    const refused = await embedded.importRepo('/wc', 'name', 'desc', 'main').catch((err) => err);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.constructor).toBe(Error);
    expect(refused.message).toBe('The Radicle import is not available');
    expect(refused.code).toBeUndefined();
    const run = jest.fn(async () => ({ rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5' }));
    embedded.setServiceImport(run);
    await expect(embedded.importRepo('/wc', 'name', 'desc', 'main')).resolves.toEqual({
      rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5',
    });
    expect(run).toHaveBeenCalledWith('/wc', 'name', 'desc', 'main');
    expect(reads).toEqual([]);
    // Unnamed again, or named something that isn't a function: refused.
    for (const none of [null, 'not a function']) {
      embedded.setServiceImport(none);
      await expect(embedded.importRepo('/wc', 'name', 'desc', 'main')).rejects.toThrow(
        'The Radicle import is not available'
      );
    }
    expect(run).toHaveBeenCalledTimes(1);
  });

  describe("the writes: the service node's rad.write and rad.unseed (plan B11)", () => {
    const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
    const ID = 'c'.repeat(40);
    /** The generation each write went to, and what it sent. */
    let writes;
    let target;
    beforeEach(() => {
      writes = [];
      target = { gen: { number: 1 }, identity: { ephemeral: false } };
      node.writeTarget = jest.fn(() => target);
      node.write = jest.fn(async (to, op, args) => {
        writes.push({ to, op, args });
        return op === 'edit_issue_state' ? { id: ID, state: args.state } : { id: ID };
      });
      node.unseed = jest.fn(async (to, rid) => {
        writes.push({ to, op: 'unseed', rid });
        return { unseeded: true };
      });
    });
    afterEach(() => {
      delete node.writeTarget;
      delete node.write;
      delete node.unseed;
    });

    test("each COB write is rad.write with today's arguments by name, and today's result", async () => {
      await expect(embedded.createIssue(RID, 'Bug', 'Steps', ['ui'])).resolves.toEqual({ id: ID });
      await expect(embedded.createIssue(RID, 'Bug', 'Steps')).resolves.toEqual({ id: ID });
      await expect(
        embedded.commentIssue(RID, 'a'.repeat(40), 'Same', 'b'.repeat(40))
      ).resolves.toEqual({
        id: ID,
      });
      await expect(embedded.commentIssue(RID, 'a'.repeat(40), 'Same')).resolves.toEqual({ id: ID });
      await expect(embedded.editIssueState(RID, 'a'.repeat(40), 'solved')).resolves.toEqual({
        id: ID,
        state: 'solved',
      });
      await expect(embedded.commentPatch(RID, 'd'.repeat(40), 'LGTM')).resolves.toEqual({ id: ID });
      await expect(embedded.unseedRepo(RID)).resolves.toEqual({ unseeded: true });
      expect(writes.map(({ op, args, rid }) => [op, args ?? rid])).toEqual([
        ['create_issue', { rid: RID, title: 'Bug', description: 'Steps', labels: ['ui'] }],
        ['create_issue', { rid: RID, title: 'Bug', description: 'Steps', labels: [] }],
        [
          'comment_issue',
          { rid: RID, issue_id: 'a'.repeat(40), body: 'Same', reply_to: 'b'.repeat(40) },
        ],
        ['comment_issue', { rid: RID, issue_id: 'a'.repeat(40), body: 'Same', reply_to: null }],
        ['edit_issue_state', { rid: RID, issue_id: 'a'.repeat(40), state: 'solved' }],
        ['comment_patch', { rid: RID, revision_id: 'd'.repeat(40), body: 'LGTM' }],
        ['unseed', RID],
      ]);
      expect(writes.every(({ to }) => to === target)).toBe(true);
      expect(reads).toEqual([]);
    });

    test('the generation is picked when the write is called, before it returns', async () => {
      const picked = target;
      const pending = embedded.createIssue(RID, 'Bug', 'Steps');
      expect(node.writeTarget).toHaveBeenCalledTimes(1);
      // A restart after the call: the write still goes to the generation
      // picked, which refuses it if it has ended (radicled-node.js).
      target = { gen: { number: 2 }, identity: { ephemeral: false } };
      await pending;
      expect(writes.map(({ to }) => to)).toEqual([picked]);
    });

    test('no generation running: stopped, and nothing is sent', async () => {
      target = null;
      await expect(embedded.createIssue(RID, 'Bug', 'Steps')).rejects.toMatchObject({
        code: 'stopped',
      });
      await expect(embedded.unseedRepo(RID)).rejects.toMatchObject({ code: 'stopped' });
      expect(writes).toEqual([]);
    });

    test('a throwaway key: COB writes refused needs_vault before anything is sent; unseeding still goes', async () => {
      target = { gen: { number: 1 }, identity: { ephemeral: true } };
      for (const write of [
        () => embedded.createIssue(RID, 'Bug', 'Steps'),
        () => embedded.commentIssue(RID, 'a'.repeat(40), 'Same'),
        () => embedded.editIssueState(RID, 'a'.repeat(40), 'closed'),
        () => embedded.commentPatch(RID, 'd'.repeat(40), 'LGTM'),
      ]) {
        await expect(write()).rejects.toMatchObject({ code: 'needs_vault' });
      }
      expect(writes).toEqual([]);
      await expect(embedded.unseedRepo(RID)).resolves.toEqual({ unseeded: true });
      expect(writes).toHaveLength(1);
    });

    test("a success main can't read is outcome_unknown; the service's errors keep their code", async () => {
      node.write.mockResolvedValueOnce({ id: 7 });
      await expect(embedded.createIssue(RID, 'Bug', 'Steps')).rejects.toMatchObject({
        code: 'outcome_unknown',
        message:
          'The Radicle node stopped before confirming this write; it may have been recorded.',
      });
      node.write.mockResolvedValueOnce({ id: ID });
      await expect(embedded.editIssueState(RID, 'a'.repeat(40), 'closed')).rejects.toMatchObject({
        code: 'outcome_unknown',
      });
      node.unseed.mockResolvedValueOnce({ unseeded: 'yes' });
      await expect(embedded.unseedRepo(RID)).rejects.toMatchObject({ code: 'outcome_unknown' });
      const quarantined = Object.assign(new Error('quarantined'), {
        code: 'quarantined',
        data: { kind: 'namespace', step: 'sigrefs' },
      });
      node.write.mockRejectedValueOnce(quarantined);
      await expect(embedded.commentPatch(RID, 'd'.repeat(40), 'LGTM')).rejects.toBe(quarantined);
    });
  });

  describe("the network operations: the service node's rad.connect_seeds and rad.clone", () => {
    /** The node's network calls, each answered as the test says. */
    let calls;
    beforeEach(() => {
      calls = [];
      node.connectSeeds = jest.fn(async (timeoutMs, options) => {
        calls.push(['connectSeeds', timeoutMs, options]);
        return {
          attempted: 1,
          connected: 1,
          target: 1,
          targetReached: true,
          elapsedMs: 3,
          failures: [],
        };
      });
      node.clone = jest.fn(
        (rid, timeoutMs, { onProgress = null, signal = null } = {}) =>
          new Promise((resolve, reject) => {
            calls.push({ rid, timeoutMs, onProgress, signal, resolve, reject });
          })
      );
    });
    afterEach(() => {
      delete node.connectSeeds;
      delete node.clone;
    });

    test('connectSeeds: 15000 by default, the report as the service gave it', async () => {
      await expect(embedded.connectSeeds()).resolves.toMatchObject({ connected: 1 });
      await expect(embedded.connectSeeds(5000)).resolves.toMatchObject({ connected: 1 });
      expect(calls.map(([, timeoutMs]) => timeoutMs)).toEqual([15000, 5000]);
      expect(reads).toEqual([]);
    });

    test('cloneRepo: no progress, 120000 by default', async () => {
      const done = embedded.cloneRepo('rad:z1');
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls[0]).toMatchObject({
        rid: 'rad:z1',
        timeoutMs: 120000,
        onProgress: null,
        signal: null,
      });
      calls[0].resolve({ ok: true });
      await expect(done).resolves.toEqual({ ok: true });
    });

    test("cloneRepoWithProgress: each event's text parsed for the callback; one that isn't JSON is logged and dropped", async () => {
      const events = [];
      const done = embedded.cloneRepoWithProgress('rad:z1', 1234, (event) => events.push(event));
      await new Promise((resolve) => setImmediate(resolve));
      const [call] = calls;
      expect(call).toMatchObject({ rid: 'rad:z1', timeoutMs: 1234 });
      call.onProgress('{"candidates":2,"phase":"resolving"}');
      call.onProgress('{"phase":');
      call.onProgress('{"phase":"peer-failed","summary":{"count":12,"reasons":["r"]}}');
      call.resolve({ ok: true });
      await expect(done).resolves.toEqual({ ok: true });
      expect(events).toEqual([
        { candidates: 2, phase: 'resolving' },
        { phase: 'peer-failed', summary: { count: 12, reasons: ['r'] } },
      ]);
      expect(embeddedLog.warn).toHaveBeenCalledWith(
        '[RadicleEmbedded] Ignoring invalid clone progress event:',
        expect.any(String)
      );
    });

    // PRIVATE MODE GUARD (#1073): a private window's seed or sync reaches
    // the progress callback in its log context, and JSON.parse's error
    // quotes part of the event (a short one whole), whose fetch errors can
    // name the Radicle storage path.
    const BAD_EVENT = '/home/alice';
    test.each([
      ['a private', true],
      ['a normal', false],
    ])('an invalid clone progress event in %s context', async (_label, isPrivate) => {
      const events = [];
      // The node hands the clone's progress back in the caller's context.
      node.clone.mockImplementationOnce(async (_rid, _timeoutMs, { onProgress }) => {
        onProgress(BAD_EVENT);
        onProgress('{"phase":"done"}');
        return { ok: true };
      });
      await privateLog.runWithPrivateLogContext(isPrivate, () =>
        embedded.cloneRepoWithProgress('rad:z1', 1234, (event) => events.push(event))
      );
      expect(events).toEqual([{ phase: 'done' }]);
      const lines = embeddedLog.warn.mock.calls.filter(([first]) =>
        String(first).includes('Ignoring invalid clone progress event')
      );
      expect(lines).toHaveLength(1);
      if (isPrivate) {
        expect(lines[0]).toEqual([
          '[RadicleEmbedded] Ignoring invalid clone progress event:',
          '<private>',
        ]);
      } else {
        expect(lines[0][1]).toContain('/home/alice');
      }
    });

    test("cancelClone: the RID's progress clone, whose cancel settles it { cancelled: true }; none, { cancelled: false }", async () => {
      await expect(embedded.cancelClone('rad:z1')).resolves.toEqual({ cancelled: false });
      const done = embedded.cloneRepoWithProgress('rad:z1', 1234, () => {});
      await new Promise((resolve) => setImmediate(resolve));
      const [call] = calls;
      expect(call.signal.aborted).toBe(false);
      await expect(embedded.cancelClone('rad:z2')).resolves.toEqual({ cancelled: false });
      await expect(embedded.cancelClone('rad:z1')).resolves.toEqual({ cancelled: true });
      expect(call.signal.aborted).toBe(true);
      // The node answers when the clone stops.
      call.resolve({ cancelled: true });
      await expect(done).resolves.toEqual({ cancelled: true });
      await expect(embedded.cancelClone('rad:z1')).resolves.toEqual({ cancelled: false });
    });
  });

  test("isStarted is the service node's: a generation that serves", () => {
    expect(embedded.isStarted()).toBe(true);
    generation = null;
    expect(embedded.isStarted()).toBe(false);
    generation = undefined;
    expect(embedded.isStarted()).toBe(false);
    embedded.setServiceNodeSource(() => null);
    expect(embedded.isStarted()).toBe(false);
    // A source that isn't a function names no node.
    embedded.setServiceNodeSource('not a function');
    expect(embedded.isStarted()).toBe(false);
  });

  test('with no node, a read is stopped', async () => {
    embedded.setServiceNodeSource(() => null);
    await expect(embedded.status()).rejects.toMatchObject({ code: 'stopped' });
    await expect(embedded.callStream('commit', {})).rejects.toMatchObject({ code: 'stopped' });
    expect(reads).toEqual([]);
  });
});

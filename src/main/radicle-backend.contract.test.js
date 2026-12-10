/**
 * The Radicle backend contract (freedom-core design 0008, "Tests first",
 * "JSON results", "The blob API" and "Main's side"): what main's Radicle
 * surface returns over a fixture repository. It runs against the real
 * freedom-radicled binary behind the production manager
 * (`test/helpers/radicle-contract-backends.js`). Skipped unless
 * FREEDOM_RADICLED_PATH points at a build, e.g.
 *   FREEDOM_RADICLED_PATH=freedom-radicled-bin/linux-x64/freedom-radicled npx jest src/main/radicle-backend.contract
 *
 * - **The fixture** (`test/helpers/radicle-fixture.js`): a Radicle home
 *   with one repository, kept as a snapshot. Each run restores it into a
 *   new home. The home names no peer, and the suite runs no network
 *   operation.
 * - **The golden vectors** (`test/fixtures/radicle-contract/vectors.json`,
 *   cases in `test/helpers/radicle-contract-cases.js`): every read op's
 *   output, in the design's three classes, and the `rad:`, `radapi:` and
 *   manager answers built on them, as libradicle v0.8.0 and main's code at
 *   the reference produced them. The service must match every byte, but
 *   for the deviations the design names (`DEVIATIONS`).
 * - **`radicle-embedded.js`'s exports:** the collected `identity` and
 *   `status`, `callStream`, `callScoped`, the clone's cancel, the writes
 *   and the import, on the restored home.
 * - **What the release binary can't show:** a test that needs a debug
 *   build's test hooks, or a feature of the design the service doesn't
 *   serve yet (`UNSERVED`), is skipped, named by what it waits for.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  BINARY_HOOKS,
  DEVIATIONS,
  HOOKS,
  UNSERVED,
  handlerDeviations,
  loadRadicledBackend,
} = require('../../test/helpers/radicle-contract-backends');
const { VECTORS_PATH, restoreSnapshot } = require('../../test/helpers/radicle-fixture');
const { vectorCases } = require('../../test/helpers/radicle-contract-cases');
const { PINNED_RADICLED_VERSION } = require('./radicle/radicled-pin');

const describeContract = process.env.FREEDOM_RADICLED_PATH ? describe : describe.skip;

const RID_RE = /^rad:z[1-9A-HJ-NP-Za-km-z]{20,60}$/;
const OID_RE = /^[0-9a-f]{40}$/;
const KIB = 1024;
const MIB = 1024 * KIB;
/** A data frame's most, and the one ring main keeps per stream (0007). */
const CHUNK = 64 * KIB;
const RING = 128 * KIB;
const NUL = String.fromCharCode(0);
const E_ACUTE = String.fromCharCode(0xe9);
const ROCKET = String.fromCodePoint(0x1f680);
const VECTORS = fs.existsSync(VECTORS_PATH)
  ? JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'))
  : null;

/** A test that needs test hooks the binary may lack (`hooks`), or a feature
 * the service doesn't serve yet (`feature`): skipped without them, named by
 * what it waits for. */
function waitingTest(name, fn, timeout, { hooks = [], feature = null } = {}) {
  for (const hook of hooks) {
    if (!HOOKS.includes(hook)) throw new Error(`unknown contract hook: ${hook}`);
  }
  const missing = hooks.filter((hook) => !BINARY_HOOKS.includes(hook));
  if (feature !== null && UNSERVED.includes(feature)) missing.unshift(feature);
  if (missing.length === 0) test(name, fn, timeout);
  else test.skip(`[waits for ${missing.join(', ')}] ${name}`, fn, timeout);
}

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const removeDir = (dir) =>
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** The collected reads `radicle-embedded.js` hands out parsed: only those
 * that may outlive their scope (0008, "JSON results"). */
const KEPT_READS = {
  identity: (e) => e.identity(),
  status: (e) => e.status(),
};

describeContract('Radicle backend contract (freedom-radicled)', () => {
  let backend;
  // The import-in-process case passed 55 s: main's log is printed again at
  // the end.
  let importStalled = false;
  let home;
  const fx = VECTORS?.fixture;
  const cases = fx ? vectorCases(fx) : new Map();

  beforeAll(async () => {
    if (!VECTORS) throw new Error(`no vectors at ${VECTORS_PATH}`);
    home = tempDir('rad-contract-');
    restoreSnapshot(home);
    backend = await loadRadicledBackend({ home });
    await backend.start();
  }, 120_000);

  afterAll(async () => {
    if (importStalled) printLog(backend, "the suite's end");
    await backend?.close();
    if (home) removeDir(home);
  }, 60_000);

  describe('the node', () => {
    test("starts on the fixture's home with the test identity", async () => {
      expect(backend.embedded.isStarted()).toBe(true);
      expect(await backend.embedded.identity()).toEqual({
        did: fx.did,
        nid: fx.did.slice('did:key:'.length),
        alias: 'FreedomContract',
      });
    });

    test('every case has its vector, and every vector its case', () => {
      const recorded = [...Object.keys(VECTORS.reads), ...Object.keys(VECTORS.handlers)].sort();
      expect([...cases.keys()].sort()).toEqual(recorded);
    });
  });

  // Golden vectors: the same bytes as v0.8.0 and main's code at the
  // reference, but for the design's deviations.
  describe('reads, byte for byte', () => {
    const deviations = DEVIATIONS;
    test("every deviation names a read vector, the design's deviation and why", () => {
      for (const [name, deviation] of Object.entries(deviations)) {
        expect(VECTORS.reads).toHaveProperty([name]);
        expect(deviation.deviation).toEqual(expect.any(String));
        expect(deviation.reason).toEqual(expect.any(String));
      }
    });

    for (const [name, expected] of Object.entries(VECTORS?.reads || {})) {
      test(`${expected.class} ${name}`, async () => {
        const { op: _op, args: _args, class: _class, ...vector } = expected;
        const record = await cases.get(name).run(backend);
        const deviation = deviations[name];
        if (!deviation) {
          expect(record).toEqual(vector);
          return;
        }
        // By design: it differs from the vector as described, and no other way.
        expect(record).not.toEqual(vector);
        expect(deviation.differs(record, vector)).toBe(true);
      });
    }
  });

  describe('handlers, byte for byte', () => {
    const deviations = fx ? handlerDeviations(fx) : {};
    test("every handler deviation names a handler vector, the design's deviation and why", () => {
      for (const [name, deviation] of Object.entries(deviations)) {
        expect(VECTORS.handlers).toHaveProperty([name]);
        expect(deviation.deviation).toEqual(expect.any(String));
        expect(deviation.reason).toEqual(expect.any(String));
      }
    });

    for (const [name, expected] of Object.entries(VECTORS?.handlers || {})) {
      test(name, async () => {
        const record = await cases.get(name).run(backend);
        const deviation = deviations[name];
        if (!deviation) {
          expect(record).toEqual(expected);
          return;
        }
        // By design: it differs from the vector as described, and no other
        // way (the record is shown when it doesn't).
        expect(record).not.toEqual(expected);
        expect(deviation.differs(record, expected) || record).toBe(true);
      });
    }

    test("the handlers let go of what they hold: a HEAD's body and a cancelled body are cancelled, and no slot or stream is left", async () => {
      const base = `rad://${fx.rid.slice('rad:'.length)}`;
      const head = await backend.rad.handleRadRequest(
        new Request(`${base}/tree/${fx.commits.second}`, { method: 'HEAD' })
      );
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
      const res = await backend.rad.handleRadRequest(
        new Request(`${base}/commits/${fx.commits.first}`)
      );
      expect(res.status).toBe(200);
      await res.body.cancel();
      await waitUntil(() => backend.admission.dwebFetchStats().active === 0);
      expect(backend.admission.dwebFetchStats()).toEqual({ active: 0, waiting: 0 });
      expect(backend.embedded.streamStats()).toEqual({ streams: 0, buffered: 0 });
      // The node reads on.
      expect(await backend.readText('repo_info', { rid: fx.rid })).toBe(
        VECTORS.reads.repo_info.body
      );
    });
  });

  // radicle-embedded.js's exports that hand out a parsed value, and the
  // clone's cancel.
  describe('the exports', () => {
    const keptVectors = Object.entries(VECTORS?.reads || {}).filter(([, vector]) =>
      Object.hasOwn(KEPT_READS, vector.op)
    );
    for (const [name, vector] of keptVectors) {
      test(`${name}: parsed as the vector, or rejected with its error`, async () => {
        const call = KEPT_READS[vector.op](backend.embedded);
        if ('error' in vector) {
          await expect(call).rejects.toThrow(vector.error);
        } else {
          expect(await call).toEqual(JSON.parse(vector.body));
        }
      });
    }

    test('cancelClone with no clone in flight answers, and changes nothing', async () => {
      await expect(backend.embedded.cancelClone(fx.rid)).resolves.toBeDefined();
      expect(await backend.readText('repo_info', { rid: fx.rid })).toBe(
        VECTORS.reads.repo_info.body
      );
    });
  });

  describe('the service', () => {
    test('node/dirty is present for the whole run, and a clean stop clears it', async () => {
      const marker = path.join(home, 'node', 'dirty');
      expect(fs.existsSync(marker)).toBe(true);
      await backend.stop();
      expect(fs.existsSync(marker)).toBe(false);
      await backend.start();
      expect(fs.existsSync(marker)).toBe(true);
    }, 60_000);

    test('no quarantine on a clean home, and a removal bound to no record removes nothing', async () => {
      expect(await backend.call('rad.quarantine_list', { page: 0 })).toEqual({
        entries: [],
        next_page: null,
      });
      await expect(
        backend.call('rad.remove_repo', { rid: fx.rid, qid: '0'.repeat(32) })
      ).rejects.toMatchObject({ code: 'not_quarantined' });
      expect(await backend.readText('repo_info', { rid: fx.rid })).toBe(
        VECTORS.reads.repo_info.body
      );
    });

    waitingTest(
      "while a repository is repaired its COB reads answer 503, and its file reads don't change",
      async () => {
        const issues = cases.get('rad GET /issues');
        const tree = cases.get(`rad GET /tree/${fx.commits.second}`);
        const release = await backend.hooks.holdRepair(fx.rid);
        try {
          const during = await issues.run(backend);
          expect(during.status).toBe(503);
          expect(JSON.parse(during.body)).toHaveProperty('error');
          expect(await tree.run(backend)).toEqual(
            VECTORS.handlers[`rad GET /tree/${fx.commits.second}`]
          );
        } finally {
          await release();
        }
        expect(await issues.run(backend)).toEqual(VECTORS.handlers['rad GET /issues']);
      },
      undefined,
      { hooks: ['holdRepair'], feature: 'repository-gate' }
    );

    test("handlers' reads stream: the head gives the length, the body the vector's bytes", async () => {
      // The first commit: the second's diff is too_large on the service.
      for (const name of ['commit first', 'tree_at second (root)', 'blob_at second README.md']) {
        const { op, args, body } = VECTORS.reads[name];
        const { head, body: stream } = await backend.embedded.callStream(op, args);
        const bytes = Buffer.from(await new Response(stream).arrayBuffer());
        expect(head).toEqual({
          content_type: 'application/json',
          bytes: Buffer.byteLength(body),
        });
        expect(bytes.toString('utf8')).toBe(body);
      }
      expect(backend.embedded.streamStats()).toEqual({ streams: 0, buffered: 0 });
    });

    waitingTest(
      'a paused stream holds one ring in main: chunks of at most 64 KiB, at most 128 KiB buffered',
      async () => {
        const restore = backend.hooks.inflate('commit', 8 * MIB);
        try {
          const { head, body } = await backend.embedded.callStream('commit', {
            rid: fx.rid,
            revision: fx.commits.second,
          });
          expect(head.bytes).toBe(8 * MIB);
          const reader = body.getReader();
          let total = (await reader.read()).value.byteLength;
          expect(total).toBeLessThanOrEqual(CHUNK);

          // Paused: the service waits for credit, main buffers one ring.
          await sleep(500);
          expect(backend.embedded.streamStats()).toEqual({
            streams: 1,
            buffered: expect.any(Number),
          });
          expect(backend.embedded.streamStats().buffered).toBeLessThanOrEqual(RING);

          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            expect(value.byteLength).toBeLessThanOrEqual(CHUNK);
            total += value.byteLength;
          }
          expect(total).toBe(head.bytes);
          expect(backend.embedded.streamStats()).toEqual({ streams: 0, buffered: 0 });
        } finally {
          restore();
        }
      },
      60_000,
      { hooks: ['inflate'] }
    );

    waitingTest(
      'four maximum-size results with paused consumers: one ring each in main, the output budget holds',
      async () => {
        const restore = backend.hooks.inflate('commit', 32 * MIB);
        const readers = [];
        try {
          for (let i = 0; i < 4; i++) {
            const { body } = await backend.embedded.callStream('commit', {
              rid: fx.rid,
              revision: fx.commits.second,
            });
            const reader = body.getReader();
            await reader.read();
            readers.push(reader);
          }
          await sleep(500);
          const { streams, buffered } = backend.embedded.streamStats();
          expect(streams).toBe(4);
          expect(buffered).toBeLessThanOrEqual(4 * RING);
          const { budget } = await backend.call('rad.stats', {});
          expect(budget.output.used).toBeLessThanOrEqual(budget.output.limit);
          expect(budget.output.limit).toBe(256 * MIB);
        } finally {
          for (const reader of readers) await reader.cancel();
          restore();
        }
        expect(backend.embedded.streamStats()).toEqual({ streams: 0, buffered: 0 });
      },
      60_000,
      { hooks: ['inflate'] }
    );

    test('collected results are parsed in a scope, and the collection budget is free once it settles', async () => {
      for (const name of ['identity', 'status', 'repo_info', 'list_seeded_repos']) {
        const { op, args, body } = VECTORS.reads[name];
        // The value is used in its scope; it can't be what the scope returns.
        const used = await backend.embedded.callScoped(op, args, async (parsed) => {
          expect(parsed).toEqual(JSON.parse(body));
          return 'used';
        });
        expect(used).toBe('used');
        await expect(
          backend.embedded.callScoped(op, args, async (parsed) => parsed)
        ).rejects.toMatchObject({ code: 'invalid_argument' });
      }
      expect(backend.embedded.collectionBudget()).toEqual({ held: 0, limit: 16 * MIB });
    });

    waitingTest(
      "each collected result has its cap: at the cap it's parsed, one byte past it is too_large",
      async () => {
        const capped = [
          ['status', {}, 64 * KIB],
          ['identity', {}, 64 * KIB],
          ['repo_info', { rid: fx.rid }, 64 * KIB],
          ['seeders', { rid: fx.rid }, 64 * KIB],
          // 3 MiB: the worst listing's measured charge fits the budget.
          ['list_seeded_repos', {}, 3 * MIB],
          ['list_repos', {}, 3 * MIB],
        ];
        for (const [op, args, cap] of capped) {
          for (const [bytes, accepted] of [
            [cap, true],
            [cap + 1, false],
          ]) {
            const restore = backend.hooks.inflate(op, bytes);
            let ran = false;
            try {
              const call = backend.embedded.callScoped(op, args, async () => {
                ran = true;
              });
              if (accepted) {
                await call;
                expect(ran).toBe(true);
              } else {
                await expect(call).rejects.toMatchObject({ code: 'too_large' });
                expect(ran).toBe(false);
              }
            } finally {
              restore();
            }
          }
        }
        expect(backend.embedded.collectionBudget().held).toBe(0);
      },
      60_000,
      { hooks: ['inflate'] }
    );

    waitingTest(
      'the 16 MiB budget: held and aborted scopes keep their bytes until they settle, and a call that finds no room is busy after 5 s',
      async () => {
        const restore = backend.hooks.inflate('list_seeded_repos', 3 * MIB);
        const entered = [];
        const settle = [];
        const values = [];
        const controllers = Array.from({ length: 7 }, () => new AbortController());
        try {
          const calls = controllers.map((controller, index) =>
            backend.embedded
              .callScoped(
                'list_seeded_repos',
                {},
                (value) =>
                  new Promise((resolve) => {
                    // The scope keeps the value it was handed until it settles.
                    values[index] = value;
                    entered.push(index);
                    settle[index] = resolve;
                  }),
                { signal: controller.signal }
              )
              .then(
                () => 'ok',
                (err) => err.code
              )
          );
          // Wait for the first result to be handed over (within the read
          // deadline), then for admissions to stop.
          await waitUntil(() => entered.length > 0, 60_000);
          await quiet(() => entered.length);
          const room = entered.length;
          const { held, limit } = backend.embedded.collectionBudget();
          expect(limit).toBe(16 * MIB);
          expect(held).toBeLessThanOrEqual(limit);
          // Each admitted scope holds a value of at least 3 MiB, and is
          // charged at least that much: so at most five fit in 16 MiB, and
          // at least one of the seven calls is still waiting after a release.
          for (const index of entered) {
            expect(JSON.stringify(values[index]).length).toBeGreaterThanOrEqual(3 * MIB);
          }
          expect(held).toBeGreaterThanOrEqual(room * 3 * MIB);
          expect(room).toBeGreaterThan(0);
          expect(room).toBeLessThanOrEqual(Math.floor((16 * MIB) / (3 * MIB)));

          // An aborted scope keeps its reservation while its callback runs.
          const aborted = entered[0];
          controllers[aborted].abort();
          await sleep(500);
          expect(entered).toHaveLength(room);
          expect(backend.embedded.collectionBudget().held).toBe(held);

          // Settled, its bytes go to a call that was waiting.
          settle[aborted]();
          await waitUntil(() => entered.length === room + 1);
          expect(backend.embedded.collectionBudget().held).toBeLessThanOrEqual(limit);

          // The calls still waiting fail busy once 5 s have passed.
          await sleep(5500);
          for (const index of entered) settle[index]?.();
          const outcomes = await Promise.all(calls);
          const busy = outcomes.filter((outcome) => outcome === 'busy');
          expect(busy.length).toBeGreaterThanOrEqual(1);
          expect(busy).toHaveLength(7 - room - 1);
          expect(backend.embedded.collectionBudget().held).toBe(0);
        } finally {
          for (const resolve of settle) resolve?.();
          restore();
        }
      },
      60_000,
      { hooks: ['inflate'] }
    );

    test('node_info composes the peer count and the repository count', async () => {
      expect(await backend.readText('node_info', {})).toBe(
        JSON.stringify({ connected_peers: 0, repos_total: 1, repos_error: null })
      );
    });

    waitingTest(
      'past 8 peer failures, progress folds into one summary; every rad.progress envelope, escaped, fits 4 KiB',
      async () => {
        // Escapes and multibyte characters all through each reason, so the
        // part an event keeps has them too: a NUL is 6 bytes in the event's
        // JSON and 7 in the envelope's, a quote and a backslash 4 each.
        const mixed = `${NUL}\\"${E_ACUTE}${ROCKET}x`;
        const reason = mixed.repeat(600);
        const envelopes = await backend.hooks.scriptedClone(fx.rid, { failures: 20, reason });

        for (const envelope of envelopes) {
          expect(typeof envelope).toBe('string');
          expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(4096);
        }
        const events = envelopes.map(progressEvent);
        const failures = events.filter((event) => event.phase === 'peer-failed');
        const summaries = failures.filter((event) => event.summary);
        const single = failures.filter((event) => !event.summary);

        expect(single.length).toBeLessThanOrEqual(8);
        expect(summaries).toHaveLength(1);
        const { summary } = summaries[0];
        expect(single.length + summary.count).toBe(20);
        expect(summary.reasons.length).toBeGreaterThan(0);
        expect(summary.reasons.length).toBeLessThanOrEqual(4);
        for (const text of [...single.map((event) => event.reason), ...summary.reasons]) {
          // Cut at character boundaries, and still holding what needs escaping.
          expect(text.isWellFormed()).toBe(true);
          expect(text.endsWith('…')).toBe(true);
          for (const part of [NUL, '\\', '"', E_ACUTE, ROCKET]) expect(text).toContain(part);
        }
        expect(events.at(-1).phase).toMatch(/^(done|failed|cancelled)$/);
      },
      undefined,
      { hooks: ['scriptedClone'] }
    );

    test("an import leaves the working copy's configuration and refs untouched", async () => {
      // Main's log, the service's among it, printed if the case hasn't
      // ended by 55 s, and again at the suite's end.
      const started = Date.now();
      const note = (text) => backend.note?.(`import test +${Date.now() - started} ms: ${text}`);
      const watch = setTimeout(() => {
        importStalled = true;
        printLog(backend, 'the import test, 55 s in');
      }, 55_000);
      // Named by its real path, as the GitHub bridge names its clone.
      const workingCopy = fs.realpathSync.native(tempDir('rad-contract-wc-'));
      try {
        note('the working copy');
        buildSmallWorkingCopy(workingCopy);
        const before = snapshotGitDir(workingCopy);
        note('importing');
        const { rid } = await backend.embedded.importRepo(
          workingCopy,
          'contract-untouched',
          'Imported in process.',
          'main'
        );
        note('imported');
        expect(rid).toMatch(RID_RE);
        expect(snapshotGitDir(workingCopy)).toEqual(before);
        // Unseeded the moment the node is up again, beside the start's
        // background node_info read: freedom-radicled 0.1.1 deadlocked
        // there on the macOS and Windows runners (freedom-core #338, fixed
        // in 0.1.2).
        await backend.embedded.unseedRepo(rid);
        note('unseeded');
      } finally {
        clearTimeout(watch);
        removeDir(workingCopy);
      }
    }, 60_000);
  });

  // What the service refuses, or reads differently, by design.
  describe('caps and text', () => {
    test("a blob over 64 MiB is too_large: refused by the read, 413 at rad:'s and radapi:'s /blob/", async () => {
      const args = { rid: fx.rid, revision: fx.commits.second, path: 'big.bin' };
      await expect(backend.readText('blob_at', args)).rejects.toMatchObject({
        code: 'too_large',
      });
      const route = `/blob/${fx.commits.second}/big.bin`;
      for (const method of ['GET', 'HEAD']) {
        const res = await backend.rad.handleRadRequest(
          new Request(`rad://${fx.rid.slice('rad:'.length)}${route}`, { method })
        );
        expect(res.status).toBe(413);
        await res.arrayBuffer();
      }
      const res = await backend.api.handleRadicleApiRequest(
        new Request(`radapi://local/api/v1/repos/${encodeURIComponent(fx.rid)}${route}`)
      );
      expect(res.status).toBe(413);
      expect(JSON.parse(await res.text())).toEqual({ error: expect.any(String) });
      // The rest of the repository reads as before.
      expect(await backend.readText('repo_info', { rid: fx.rid })).toBe(
        VECTORS.reads.repo_info.body
      );
    }, 60_000);

    test('a blob over 64 MiB is too_large at /raw/ too: 413 for GET and HEAD', async () => {
      for (const method of ['GET', 'HEAD']) {
        const res = await backend.rad.handleRadRequest(
          new Request(`rad://${fx.rid.slice('rad:'.length)}/raw/${fx.commits.second}/big.bin`, {
            method,
          })
        );
        expect(res.status).toBe(413);
        await res.arrayBuffer();
      }
    }, 60_000);

    test("a text blob that isn't valid UTF-8 reads as lossy text, the same bytes through the read and the handler", async () => {
      const workingCopy = tempDir('rad-contract-wc-');
      try {
        // Latin-1 text: each byte above 0x7f is invalid UTF-8 on its own.
        const content = Buffer.from([
          0x63, 0x61, 0x66, 0xe9, 0x20, 0x63, 0x72, 0xe8, 0x6d, 0x65, 0x0a,
        ]);
        const revision = buildSmallWorkingCopy(workingCopy, { name: 'latin1.txt', content });
        const { rid } = await backend.embedded.importRepo(
          workingCopy,
          'contract-latin1',
          'Latin-1 text.',
          'main'
        );
        // The JSON endpoint stays as it is: `from_utf8_lossy` text, not
        // binary, U+FFFD for each invalid byte.
        const expected = `{"binary":false,"name":"latin1.txt","content":${JSON.stringify(
          content.toString('utf8')
        )}}`;
        expect(expected).toContain(String.fromCharCode(0xfffd));
        expect(await backend.readText('blob_at', { rid, revision, path: 'latin1.txt' })).toBe(
          expected
        );
        const res = await backend.rad.handleRadRequest(
          new Request(`rad://${rid.slice('rad:'.length)}/blob/${revision}/latin1.txt`)
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(expected);
        await backend.embedded.unseedRepo(rid);
      } finally {
        removeDir(workingCopy);
      }
    }, 60_000);
  });

  // The raw endpoint: `rad://<rid>/raw/<commit>/<path>`.
  describe('the blob API', () => {
    const raw = (file, { method = 'GET', range = null } = {}) =>
      backend.rad.handleRadRequest(
        new Request(`rad://${fx.rid.slice('rad:'.length)}/raw/${fx.commits.second}/${file}`, {
          method,
          headers: range ? { Range: range } : {},
        })
      );
    const README = 'README.md';
    const readmeBytes = () =>
      Buffer.from(JSON.parse(VECTORS.reads[`blob_at second ${README}`].body).content, 'utf8');
    const blobOid = (bytes) =>
      crypto
        .createHash('sha1')
        .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
        .digest('hex');

    test('the whole blob: 200 with its bytes and inert headers', async () => {
      const bytes = readmeBytes();
      const res = await raw(README);

      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
      expect(res.headers.get('content-length')).toBe(String(bytes.length));
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('etag')).toBe(`"${blobOid(bytes)}"`);
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe('sandbox');
      expect(res.headers.get('content-type')).not.toMatch(/html|xml|javascript|svg/i);
    });

    test('content types come from an inert allowlist', async () => {
      const types = {
        'notes.txt': 'text/plain; charset=utf-8',
        'image.png': 'image/png',
        link: 'application/octet-stream',
      };
      for (const [file, type] of Object.entries(types)) {
        const res = await raw(file);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe(type);
        await res.arrayBuffer();
      }
    });

    test('ranges: 206 with Content-Range, an end past EOF clamped', async () => {
      const bytes = readmeBytes();
      const size = bytes.length;
      const cases = [
        ['bytes=0-9', 0, 9],
        ['bytes=5-', 5, size - 1],
        ['bytes=-10', size - 10, size - 1],
        [`bytes=5-${size + 1000}`, 5, size - 1],
      ];
      for (const [range, start, end] of cases) {
        const res = await raw(README, { range });
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${size}`);
        expect(res.headers.get('content-length')).toBe(String(end - start + 1));
        expect(Buffer.from(await res.arrayBuffer()).equals(bytes.subarray(start, end + 1))).toBe(
          true
        );
      }
    });

    test('a start past EOF is 416; several ranges are the whole blob', async () => {
      const size = readmeBytes().length;
      const past = await raw(README, { range: `bytes=${size}-` });
      expect(past.status).toBe(416);
      expect(past.headers.get('content-range')).toBe(`bytes */${size}`);
      await past.arrayBuffer();

      const several = await raw(README, { range: 'bytes=0-1,4-5' });
      expect(several.status).toBe(200);
      expect((await several.arrayBuffer()).byteLength).toBe(size);
    });

    test('a zero-length blob: 200 with no range, 416 with one', async () => {
      const whole = await raw('empty.txt');
      expect(whole.status).toBe(200);
      expect(whole.headers.get('content-length')).toBe('0');
      expect((await whole.arrayBuffer()).byteLength).toBe(0);

      const ranged = await raw('empty.txt', { range: 'bytes=0-' });
      expect(ranged.status).toBe(416);
      expect(ranged.headers.get('content-range')).toBe('bytes */0');
      await ranged.arrayBuffer();
    });

    test('HEAD answers as GET would, with no body, with and without a range', async () => {
      for (const [range, status] of [
        [null, 200],
        ['bytes=0-9', 206],
        ['bytes=999999-', 416],
      ]) {
        const get = await raw(README, { range });
        expect(get.status).toBe(status);
        await get.arrayBuffer();
        const head = await raw(README, { method: 'HEAD', range });
        expect(head.status).toBe(get.status);
        expect([...head.headers]).toEqual([...get.headers]);
        expect(head.body).toBeNull();
      }
    });
  });

  // Writes change the restored home, so they come after every other test.
  describe('writes', () => {
    test('an issue created, commented on and closed reads back as written', async () => {
      const e = backend.embedded;
      const created = await e.createIssue(fx.rid, 'Written by the suite', 'Body text.', ['suite']);
      expect(created.id).toMatch(OID_RE);
      const comment = await e.commentIssue(fx.rid, created.id, 'A comment.', null);
      expect(comment.id).toMatch(OID_RE);
      const closed = await e.editIssueState(fx.rid, created.id, 'closed');
      expect(closed).toEqual({ id: created.id, state: 'closed' });

      // Read back as the service serves it: the `issue` and `issues`
      // reads' text (`rad.read`).
      const issue = JSON.parse(await backend.readText('issue', { rid: fx.rid, id: created.id }));
      expect(issue).toMatchObject({
        id: created.id,
        title: 'Written by the suite',
        labels: ['suite'],
        state: { status: 'closed' },
        author: { id: fx.did },
      });
      expect(issue.discussion.map((entry) => entry.body)).toEqual(['Body text.', 'A comment.']);
      const issues = JSON.parse(await backend.readText('issues', { rid: fx.rid }));
      expect(issues.map((entry) => entry.id)).toContain(created.id);
    });

    test('a comment on an unknown patch revision is refused', async () => {
      const since = new Date().toISOString();
      const refused = await backend.embedded
        .commentPatch(fx.rid, '0'.repeat(40), 'A comment.')
        .then(
          () => null,
          (err) => err
        );
      expect(refused).toBeInstanceOf(Error);
      // On the service (0008, Writes; deviation `outcome-unknown`): libradicle
      // refuses it past the mutation start, so its outcome is unknown, and
      // the repository is repaired online. Its COB reads answer `stopped`
      // until that repair is over, then read as before.
      expect(refused).toMatchObject({
        code: 'outcome_unknown',
        message:
          'The Radicle node stopped before confirming this write; it may have been recorded.',
      });
      let issues = null;
      const refusedAt = Date.now();
      for (let i = 0; i < 200 && issues === null; i += 1) {
        issues = await backend.readText('issues', { rid: fx.rid }).catch((err) => {
          expect(err.code).toBe('stopped');
          return null;
        });
        if (issues === null) await sleep(50);
      }
      // The repair is over within a second on every runner (0.7 s on
      // Windows), but twice on Windows it was still running past 11 s
      // (2026-11-29 on radicled 0.2.0, 2026-12-07 on 0.4.3) while the rest
      // of the suite kept its pace: the service's stall, not this wait's.
      // Say so, with what main and the service logged since the write.
      if (issues === null) {
        printLog(backend, `the repair still running ${Date.now() - refusedAt} ms after the refusal`, since);
      }
      expect({ repairOver: issues !== null }).toEqual({ repairOver: true });
      expect(JSON.parse(issues).map((entry) => entry.id)).toEqual(
        expect.arrayContaining(Object.values(fx.issues))
      );
    }, 30_000);

    test('the fixture repository unseeded is no longer listed as seeded', async () => {
      const listed = async () =>
        JSON.parse(await backend.readText('list_seeded_repos')).map((repo) => repo.rid);
      expect(await listed()).toContain(fx.rid);
      await expect(backend.embedded.unseedRepo(fx.rid)).resolves.toEqual({ unseeded: true });
      expect(await listed()).not.toContain(fx.rid);
    });

    test('an imported repository is listed and seeded, then unseeded', async () => {
      // Named by its real path, as the GitHub bridge names its clone.
      const workingCopy = fs.realpathSync.native(tempDir('rad-contract-wc-'));
      try {
        buildSmallWorkingCopy(workingCopy);
        const e = backend.embedded;
        const { rid } = await e.importRepo(workingCopy, 'contract-import', 'Imported.', 'main');
        expect(rid).toMatch(RID_RE);
        // What each process got from the OS, as main logged it at its spawn,
        // for the run's log. On Windows from freedom-radicled 0.4.0 the
        // import stays on step 1, unrelaunched (design 0010's 2026-12-03
        // amendment, T13), and serve, started again after it, runs under
        // the restricted token with its job (D4), or the job alone where
        // its broker served on step 1 (T12).
        const loggedConfinement = (prefix) => {
          const marker = `${prefix} {`;
          const line = backend
            .recentLog()
            .filter((entry) => entry.includes(marker))
            .at(-1);
          expect({ prefix, logged: line !== undefined }).toEqual({ prefix, logged: true });
          return JSON.parse(line.slice(line.indexOf(marker) + marker.length - 1));
        };
        const importConfinement = loggedConfinement(
          '[Radicle] freedom-radicled import confinement'
        );
        const serveConfinement = loggedConfinement('[Radicle] freedom-radicled confinement');
        console.log(
          `freedom-radicled import confinement on ${process.platform}: ${JSON.stringify(importConfinement)}`
        );
        console.log(
          `freedom-radicled serve confinement on ${process.platform}, after the import: ${JSON.stringify(serveConfinement)}`
        );
        // The Radicle panel's Sandbox row reads the same process's report.
        const { service, confinement } = await backend.manager.getConnections();
        expect(confinement.mechanism).toBe(serveConfinement.mechanism);
        if (process.platform === 'win32' && service === PINNED_RADICLED_VERSION) {
          expect(importConfinement.mechanism).toBe('job');
          expect(['restricted-token+job', 'job']).toContain(serveConfinement.mechanism);
        }
        // Read as the service serves them: the text of each op.
        const rids = async (op) => JSON.parse(await backend.readText(op)).map((repo) => repo.rid);
        expect(await rids('list_repos')).toContain(rid);
        expect(await rids('list_seeded_repos')).toContain(rid);
        expect(JSON.parse(await backend.readText('repo_info', { rid }))).toMatchObject({
          rid,
          name: 'contract-import',
          defaultBranch: 'main',
          delegates: [fx.did],
        });

        await e.unseedRepo(rid);
        expect(await rids('list_seeded_repos')).not.toContain(rid);
      } finally {
        removeDir(workingCopy);
      }
    }, 60_000);

    test('a stop and a start keep the home as it was', async () => {
      await backend.stop();
      expect(backend.embedded.isStarted()).toBe(false);
      await backend.start();
      expect(await backend.readText('tree_at', VECTORS.reads['tree_at second (root)'].args)).toBe(
        VECTORS.reads['tree_at second (root)'].body
      );
    }, 60_000);
  });
});

/** Prints main's last log lines, the service's among them, where the
 * backend keeps them, or only those logged from `since` (an ISO time):
 * what an import that doesn't end was waiting for, or a repair. */
function printLog(backend, when, since = '') {
  const lines = backend?.recentLog?.()?.filter((line) => line >= since);
  if (lines)
    console.error(`main's log at ${when}, last ${lines.length} lines:\n${lines.join('\n')}`);
}

/** A small working copy for imports: one commit with one file. Returns the
 * commit. */
function buildSmallWorkingCopy(dir, { name = 'file.txt', content = `imported at ${dir}\n` } = {}) {
  const { execFileSync } = require('child_process');
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Contract Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Contract Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '1700000200 +0000',
    GIT_COMMITTER_DATE: '1700000200 +0000',
  };
  const git = (args, input) =>
    execFileSync('git', args, { cwd: dir, env, input }).toString().trim();
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const file = git(['hash-object', '-w', '--stdin'], content);
  const tree = git(['mktree'], `100644 blob ${file}\t${name}\n`);
  const commit = git(['commit-tree', tree, '-m', 'Imported']);
  git(['update-ref', 'refs/heads/main', commit]);
  return commit;
}

/** A working copy's configuration and refs, as text. */
function snapshotGitDir(dir) {
  const gitDir = path.join(dir, '.git');
  const refs = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else refs.push([path.relative(gitDir, full), fs.readFileSync(full, 'utf8')]);
    }
  };
  walk(path.join(gitDir, 'refs'));
  return {
    config: fs.readFileSync(path.join(gitDir, 'config'), 'utf8'),
    refs: refs.sort(),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `read()` has stayed the same for 500 ms (at most 10 s). */
async function quiet(read) {
  let last = read();
  let stable = 0;
  for (let i = 0; i < 200 && stable < 10; i++) {
    await sleep(50);
    const now = read();
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

/** The progress event a `rad.progress` envelope carries, as a JSON string. */
function progressEvent(envelope) {
  const message = JSON.parse(envelope);
  const params = message.params ?? message;
  expect(typeof params.event).toBe('string');
  return JSON.parse(params.event);
}

/** Polls `predicate` until it holds, for up to 5 s. */
async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!predicate()) throw new Error('timed out waiting');
}

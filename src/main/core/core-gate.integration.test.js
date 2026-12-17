/**
 * Profile delete and freedom-cored's gate, against the real binary
 * (freedom-core design 0001, "Lifetime lock"). Skipped unless
 * FREEDOM_CORED_PATH points at a build, e.g.
 *   FREEDOM_CORED_PATH=freedom-cored-bin/linux-x64/freedom-cored npx jest src/main/core/core-gate
 * or FREEDOM_CORED_GATE_TEST=1 asks for the binary `npm run core:download`
 * fetched, which must then be there (CI's e2e-desktop job, on each OS).
 *
 * - a delete while the profile's core runs waits out the binary's 5 s of
 *   retries, then fails, and changes nothing; once the core has stopped, it
 *   goes through, and no core starts on the profile while it runs, before
 *   the identity directory moves aside or after (the empty directory such a
 *   core makes goes too);
 * - the packaged default profile's delete, in the macOS and Windows layout
 *   (the lock directory inside the app data root), leaves another
 *   profile's running core its gate: a second core on that profile still
 *   can't start;
 * - a delete whose `hold-lock` is killed mid-delete, as the old identity
 *   directory's removal or the walk begins, leaves a core started then its
 *   new identity directory, and reports the loss; also when the walk can't
 *   remove the publish history that core opened (Windows), which it spares
 *   and names, giving that refusal as the loss's cause.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// FREEDOM_CORED_PATH is a development build's override.
jest.mock('electron', () => ({ app: { isPackaged: false } }), { virtual: true });

const { CoreClient } = require('./core-client');
const { getCoredBinaryPath } = require('./cored-binary');
const { withCoreGate } = require('./core-gate');
const fsOffload = require('../fs-offload');
const { deleteProfile, ensureProfile, loadCatalog } = require('../profile-catalog');

const required = process.env.FREEDOM_CORED_GATE_TEST === '1';
const binary = process.env.FREEDOM_CORED_PATH || (required ? getCoredBinaryPath() : null);
if (required && !fs.existsSync(binary)) {
  throw new Error('FREEDOM_CORED_GATE_TEST=1 needs freedom-cored: run npm run core:download');
}
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
// Past the binary's 5 s of retries, with room to spare on a slow runner.
const REFUSAL_MS = 30_000;

function core(identityDir, lockDir) {
  return new CoreClient({
    spawn,
    command: binary,
    args: [
      'serve',
      '--data-dir',
      identityDir,
      '--lock-dir',
      lockDir,
      '--parent-pid',
      String(process.pid),
    ],
    log: quietLog,
    shellVersion: 'jest',
    grantRoot: path.dirname(identityDir),
  });
}

// Jest's default 5 s is also its hooks' limit: an afterEach that stops the
// case's core (a 3 s grace, then a kill it waits on) can pass it on a loaded
// Windows runner, and the rest of it would run on into the next case. The
// tests keep their own, longer limits.
jest.setTimeout(30_000);

describeIfBinary("profile delete and the real freedom-cored's gate", () => {
  let root;
  const running = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-core-gate-'));
  });

  afterEach(async () => {
    // What this case owns, taken before the first await: past the hook's limit
    // the rest runs on after the next case's beforeEach has replaced them.
    const caseRoot = root;
    for (const client of running.splice(0)) await client.stop();
    fs.rmSync(caseRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  async function started(identityDir, lockDir) {
    const client = core(identityDir, lockDir);
    running.push(client);
    await client.start();
    return client;
  }

  test(
    "a delete while the profile's core runs fails and changes nothing; once it has stopped, it goes through",
    async () => {
      const appRoot = path.join(root, 'Freedom Dev', 'freedom-browser-abcdef12');
      const lockDir = path.join(root, 'Freedom', 'locks');
      const options = {
        checkoutHash: 'abcdef12',
        defaultProfileDir: path.join(appRoot, 'Profiles', 'default'),
        dev: true,
      };
      ensureProfile(appRoot, 'default', options);
      const { record } = ensureProfile(appRoot, 'work', options);
      const identityDir = path.join(record.dir, 'identity');
      const workCore = await started(identityDir, lockDir);
      await expect(workCore.request('vault.status')).resolves.toMatchObject({ exists: false });
      const marker = path.join(identityDir, 'still-here');
      fs.writeFileSync(marker, 'the core is using this directory');
      const gate = (dir, fn) => withCoreGate(dir, fn, { lockDir, log: quietLog });

      const startedAt = Date.now();
      await expect(
        deleteProfile(appRoot, 'work', 'Work', { ...options, withCoreGate: gate })
      ).rejects.toMatchObject({ name: 'CoreGateError', code: 'lock_held' });
      // hold-lock waited out its contention retries before refusing.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_500);
      expect(fs.readFileSync(marker, 'utf-8')).toBe('the core is using this directory');
      expect(loadCatalog(appRoot).profiles.map((p) => p.id)).toEqual(['default', 'work']);

      await workCore.stop();
      const tryCore = async () => {
        const late = core(identityDir, lockDir);
        running.push(late);
        return late.start().then(
          () => 'started',
          (err) => err.code
        );
      };
      let coreDuringDelete = null;
      let coreAfterFence = null;
      const realRemovePath = fsOffload.removePath;
      // Once the identity directory has moved aside: a core makes a new one,
      // then waits out the gate and gives up.
      const rmSpy = jest.spyOn(fsOffload, 'removePath').mockImplementation(async (target, opts) => {
        if (coreAfterFence === null) {
          coreAfterFence = await tryCore();
          expect(fs.readdirSync(identityDir)).toEqual([]);
        }
        return realRemovePath(target, opts);
      });
      try {
        await deleteProfile(appRoot, 'work', 'Work', {
          ...options,
          withCoreGate: gate,
          // Under the core's gate, before anything is removed: no core starts.
          withIpfsGate: async (_dir, fn) => {
            coreDuringDelete = await tryCore();
            return fn();
          },
        });
      } finally {
        rmSpy.mockRestore();
      }
      expect(coreDuringDelete).toBe('core_unavailable');
      expect(coreAfterFence).toBe('core_unavailable');
      // That empty directory went too, under the gate still held.
      expect(fs.existsSync(record.dir)).toBe(false);
      expect(loadCatalog(appRoot).profiles.map((p) => p.id)).toEqual(['default']);
    },
    REFUSAL_MS * 3
  );

  // The gate is held for the whole delete only while its holder lives:
  // killed, it releases the lock, and a core can start on the profile while
  // the removal runs. The identity directory moved aside first, so that core
  // makes a new one, which the removal leaves alone. It opens the profile's
  // publish history at once (its hello names swarm_stores), which Windows
  // won't let the walk remove while it is open: that file is spared too,
  // and the loss is still reported, naming it, the refusal as its cause.
  // Linux removes an open file, so each moment is also played with
  // fs-offload refusing the replacement's open publish history as Windows
  // does, and the delete told it runs on Windows.
  const PUBLISH_HISTORY = 'publish-history.sqlite';
  const MOMENTS = [
    [
      "as the old identity directory's removal begins",
      {
        on: 'removePath',
        at: (target) => path.basename(target).startsWith('.identity.deleting-'),
      },
    ],
    [
      'as the walk of the profile begins',
      {
        on: 'readdir',
        at: (dir, record) => path.resolve(dir) === path.resolve(record.dir),
      },
    ],
  ];
  test.each([
    ...MOMENTS.map(([moment, how]) => [moment, '', { ...how, refuseOpen: false }]),
    ...MOMENTS.map(([moment, how]) => [
      moment,
      ', its open publish history refused as Windows refuses it,',
      { ...how, refuseOpen: true },
    ]),
  ])(
    'a delete whose hold-lock is killed %s%s leaves a core started then its identity directory',
    async (_moment, _refusal, { on, at, refuseOpen }) => {
      const appRoot = path.join(root, 'Freedom Dev', 'freedom-browser-abcdef12');
      const lockDir = path.join(root, 'Freedom', 'locks');
      const options = {
        checkoutHash: 'abcdef12',
        defaultProfileDir: path.join(appRoot, 'Profiles', 'default'),
        dev: true,
      };
      ensureProfile(appRoot, 'default', options);
      const { record } = ensureProfile(appRoot, 'work', options);
      const identityDir = path.join(record.dir, 'identity');
      const oldCore = await started(identityDir, lockDir);
      await oldCore.stop();
      fs.writeFileSync(path.join(identityDir, 'old-marker'), 'the deleted profile');
      fs.writeFileSync(path.join(record.dir, 'history.db'), 'h');
      // The old core made the profile's publish history; the walk meets it.
      expect(fs.existsSync(path.join(record.dir, PUBLISH_HISTORY))).toBe(true);

      let holder = null;
      const gate = (dir, fn) =>
        withCoreGate(dir, fn, {
          lockDir,
          log: quietLog,
          spawn: (...args) => {
            holder = spawn(...args);
            return holder;
          },
        });
      let replacement = null;
      const replace = async () => {
        const exited = new Promise((resolve) => holder.once('exit', resolve));
        holder.kill('SIGKILL');
        await exited;
        replacement = await started(identityDir, lockDir);
        fs.writeFileSync(path.join(identityDir, 'new-marker'), 'the new core');
      };
      const refused = [];
      const realReaddir = fs.promises.readdir;
      const readdirSpy = jest
        .spyOn(fs.promises, 'readdir')
        .mockImplementation(async (dir, ...rest) => {
          if (!replacement && on === 'readdir' && at(dir, record)) await replace();
          return realReaddir.call(fs.promises, dir, ...rest);
        });
      const realRemovePath = fsOffload.removePath;
      const removeSpy = jest
        .spyOn(fsOffload, 'removePath')
        .mockImplementation(async (target, ...rest) => {
          if (!replacement && on === 'removePath' && at(target, record)) await replace();
          if (refuseOpen && replacement && path.basename(target).startsWith(PUBLISH_HISTORY)) {
            // fs-offload's error for Windows's refusal (toError).
            refused.push(target);
            throw Object.assign(new Error(`EPERM, Permission denied: '${target}'`), {
              code: 'EPERM',
              path: target,
            });
          }
          return realRemovePath.call(fsOffload, target, ...rest);
        });

      let error;
      try {
        error = await deleteProfile(appRoot, 'work', 'Work', {
          ...options,
          withCoreGate: gate,
          // Windows's refusal, under Windows's rules.
          ...(refuseOpen ? { platform: 'win32' } : {}),
        }).then(
          () => null,
          (err) => err
        );
      } finally {
        readdirSpy.mockRestore();
        removeSpy.mockRestore();
      }

      expect(error?.message).toContain(
        'The profile was deleted, but its core lock was lost during the delete'
      );
      if (refuseOpen) {
        expect(refused.length).toBeGreaterThan(0);
        expect(error.cause).toMatchObject({ code: 'EPERM', path: refused[0] });
        // Spared, and named: the replacement has it open.
        expect(fs.existsSync(path.join(record.dir, PUBLISH_HISTORY))).toBe(true);
        expect(error.message).toMatch(
          / A core started since had publish-history\.sqlite.* open, so /
        );
      }
      expect(replacement).not.toBeNull();
      await expect(replacement.request('vault.status')).resolves.toMatchObject({ exists: false });
      expect(fs.readFileSync(path.join(identityDir, 'new-marker'), 'utf-8')).toBe('the new core');
      expect(fs.existsSync(path.join(identityDir, 'old-marker'))).toBe(false);
      // The replacement core runs on: its hello names swarm_stores (the core
      // is the only Swarm backend), so the publish history it opened in the
      // profile's directory is its own; nothing of the deleted profile's is.
      expect(
        fs.readdirSync(record.dir).filter((name) => !name.startsWith(PUBLISH_HISTORY))
      ).toEqual(['identity']);
      expect(loadCatalog(appRoot).profiles.map((p) => p.id)).toEqual(['default']);
    },
    REFUSAL_MS
  );

  // macOS and Windows: <appData>/Freedom is both the packaged app data root
  // (the default profile's directory) and the lock directory's parent.
  test(
    "the default profile's delete leaves another profile's core its gate (macOS and Windows layout)",
    async () => {
      const appRoot = path.join(root, 'Freedom');
      const lockDir = path.join(appRoot, 'locks');
      ensureProfile(appRoot, 'default', { defaultProfileDir: appRoot });
      const { record: work } = ensureProfile(appRoot, 'work', { defaultProfileDir: appRoot });
      const workIdentity = path.join(work.dir, 'identity');
      await started(workIdentity, lockDir);

      await deleteProfile(appRoot, 'default', 'My Profile', {
        withCoreGate: (dir, fn) => withCoreGate(dir, fn, { lockDir, log: quietLog }),
      });

      expect(loadCatalog(appRoot).profiles.map((p) => p.id)).toEqual(['work']);
      expect(fs.existsSync(path.join(appRoot, 'identity'))).toBe(false);
      const second = core(workIdentity, lockDir);
      running.push(second);
      await expect(second.start()).rejects.toMatchObject({ code: 'core_unavailable' });
    },
    REFUSAL_MS
  );
});

/**
 * Which job a window's phone panel shows, and what the chrome can do to it
 * (freedom-core design 0012, "The phone panel (PHN-3)": "Which job shows",
 * "The chrome keeps", the sender checks and the lifecycle), main's side:
 * the bridge's three tiers, first in, first out (the core's jobs, main's
 * account checks, connect jobs), the per-window caps (one account check,
 * one connect job, one Safe owner's phone step the chrome started), the
 * connect call's answer, `phone:qr`, and the end of each class of job with
 * its panel. The window's panel is faked at its IPC
 * (test/helpers/fake-phone-panels.js); the core's phone methods are mocked.
 */

const mockIpc = { on: {}, handle: {} };
const mockWindows = new Map();
let mockFocused = null;

jest.mock('electron', () => ({
  ipcMain: {
    on: (channel, handler) => {
      mockIpc.on[channel] = handler;
    },
    handle: (channel, handler) => {
      mockIpc.handle[channel] = handler;
    },
  },
  BrowserWindow: {
    getFocusedWindow: () => mockFocused,
    getAllWindows: () => [...mockWindows.values()],
    fromId: (id) => mockWindows.get(id) ?? null,
    fromWebContents: (contents) => [...mockWindows.values()].find((win) => win.webContents === contents) ?? null,
  },
}));

const mockPhone = { job: jest.fn(), sent: jest.fn(), result: jest.fn() };
jest.mock('../../core/vault-backend', () => ({ vaultBackend: { phone: mockPhone } }));
jest.mock('../../approvals/approvals-document', () => ({
  ...jest.requireActual('../../approvals/approvals-document'),
  isApprovalsDocumentEnabled: () => false,
}));

const { installFakePhonePanels } = require('../../../../test/helpers/fake-phone-panels');

let panels = installFakePhonePanels();
const bridge = require('./bridge');
const { REMOTE_ERROR_CODES } = require('./errors');

bridge.registerRemoteSignerIpc();

/** A chrome window: its chrome's webContents (id 70 + n) and its own panel. */
function makeWindow(id) {
  const win = {
    id,
    isDestroyed: () => false,
    webContents: { id: 70 + id, isDestroyed: () => false, send: jest.fn() },
  };
  mockWindows.set(id, win);
  return win;
}

const tick = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

let win1;
let win2;
let coreJobs = 0;

beforeEach(() => {
  mockWindows.clear();
  win1 = makeWindow(1);
  win2 = makeWindow(2);
  mockFocused = win1;
  panels = installFakePhonePanels();
  mockPhone.job.mockReset();
  mockPhone.sent.mockReset();
  mockPhone.result.mockReset();
  // Main's own end of a core job, and the panel's answers, as the core
  // answers them: a failure with the code given.
  mockPhone.result.mockImplementation(async ({ error }) =>
    error ? { outcome: 'failed', code: error.code ?? 'REMOTE_UNKNOWN', message: 'failed' } : { signature: '0xsig' }
  );
  mockPhone.sent.mockResolvedValue({});
  mockPhone.job.mockImplementation(async () => {
    coreJobs += 1;
    return {
      job: `core-${coreJobs}`,
      expires_in_ms: 300_000,
      request: { method: 'personal_sign', params: ['0x6869', '0xabc'] },
    };
  });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  // Every job left open ends with its panel, so no cap outlives its test.
  for (const job of bridge.openJobsForTests()) await panels.gone(job.panel);
  console.warn.mockRestore();
  jest.useRealTimers();
});

const panelOf = (win) => panels.panelFor(win);
const shown = (win) => panels.shown(panelOf(win));
const sentTo = (win, channel) => panels.of(panelOf(win), channel);
const lastJobId = (win) => sentTo(win, 'phone:job').at(-1).jobId;
const fromPanel = (win) => ({ sender: { id: panelOf(win).contentsId } });
const respond = (win, payload) => mockIpc.on['phone:response'](fromPanel(win), payload);
const settled = (promise) => {
  const state = { done: false, value: undefined, error: undefined };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error) => Object.assign(state, { done: true, error })
  );
  return state;
};

/** A page's (or main's) signing job: the core's, the first tier. */
async function coreJob(win = win1, request = {}) {
  mockFocused = win;
  const promise = bridge.requestPhoneJob({ walletIndex: 3, address: '0xabc', method: 'message', payload: {}, ...request });
  const state = settled(promise);
  await tick();
  return { jobId: lastJobId(win), promise, state };
}

/** A Safe owner's step the chrome started: the core's job, opened through the cap. */
function chromeSafeStep(win, label, life = 300_000) {
  const opened = { job: `safe-${label}`, expires_in_ms: life, request: { method: 'eth_signTypedData_v4', params: ['0xabc', '{}'] } };
  const ran = jest.fn(() => bridge.relayPhoneJob(opened, { panel: panelOf(win), walletIndex: 6, address: '0xabc' }));
  const promise = bridge.withChromeSafeStep(win.id, ran);
  return { jobId: opened.job, ran, promise, state: settled(promise) };
}

describe('which job shows: three tiers, first in, first out', () => {
  test('the oldest core job shows; a newer one waits behind it, and shows once it ends', async () => {
    const a = await coreJob();
    const b = await coreJob();
    expect(shown(win1)).toBe(a.jobId);
    respond(win1, { jobId: a.jobId, result: '0xsig' });
    await tick();
    expect(a.state.value).toBe('0xsig');
    expect(shown(win1)).toBe(b.jobId);
    respond(win1, { jobId: b.jobId, result: '0xsig' });
    await tick();
    // None left: the panel hides.
    expect(shown(win1)).toBeNull();
  });

  test("a lower tier waits behind the core's jobs however new, and never moves them", async () => {
    const check = settled(bridge.requestAccountCheck({ walletIndex: null, address: '0xabc', method: 'personal_sign', params: [], purpose: 'account-check' }));
    const checkId = lastJobId(win1);
    expect(shown(win1)).toBe(checkId);
    // A core job opened after the check still comes first.
    const core = await coreJob();
    expect(shown(win1)).toBe(core.jobId);
    const connect = settled(bridge.requestConnect(win1));
    const connectId = lastJobId(win1);
    expect(shown(win1)).toBe(core.jobId);
    respond(win1, { jobId: core.jobId, result: '0xsig' });
    await tick();
    expect(shown(win1)).toBe(checkId);
    respond(win1, { jobId: checkId, result: '0xcheck' });
    await tick();
    expect(check.value).toBe('0xcheck');
    expect(shown(win1)).toBe(connectId);
    expect(connect.done).toBe(false);
  });
});

describe("Safe owner's steps across Safes and windows", () => {
  test("one window's second step, for another Safe, is refused at once; a page's job waits behind the first alone", async () => {
    const a = chromeSafeStep(win1, 'A');
    await tick();
    expect(a.ran).toHaveBeenCalledTimes(1);
    const b = chromeSafeStep(win1, 'B');
    await tick();
    // Refused before anything ran: no job opened, no Safe held.
    expect(b.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.BUSY, requestDelivered: false });
    expect(b.ran).not.toHaveBeenCalled();
    expect(sentTo(win1, 'phone:job').map((job) => job.jobId)).toEqual(['safe-A']);

    const page = await coreJob(win1);
    expect(shown(win1)).toBe('safe-A');
    respond(win1, { jobId: 'safe-A', result: '0xsig' });
    await tick();
    expect(a.state.done).toBe(true);
    expect(shown(win1)).toBe(page.jobId);
    // The window may start a step again once its first has ended.
    const c = chromeSafeStep(win1, 'C');
    await tick();
    expect(c.ran).toHaveBeenCalledTimes(1);
    // ...which waits behind the page's job.
    expect(shown(win1)).toBe(page.jobId);
  });

  test("a second window's step opens in its own panel while the first window's is open", async () => {
    const a = chromeSafeStep(win1, 'A');
    const other = chromeSafeStep(win2, 'B');
    await tick();
    expect(a.ran).toHaveBeenCalled();
    expect(other.ran).toHaveBeenCalled();
    expect(shown(win1)).toBe('safe-A');
    expect(shown(win2)).toBe('safe-B');
  });

  test("a step the user starts on the approvals document's board isn't refused because of the chrome's", async () => {
    chromeSafeStep(win1, 'A');
    await tick();
    // The board's step goes straight to the relay, not through the chrome's cap.
    const board = settled(
      bridge.relayPhoneJob(
        { job: 'board-1', expires_in_ms: 300_000, request: { method: 'eth_signTypedData_v4', params: [] } },
        { panel: panelOf(win1) }
      )
    );
    await tick();
    expect(board.done).toBe(false);
    expect(sentTo(win1, 'phone:job').map((job) => job.jobId)).toEqual(['safe-A', 'board-1']);
    // First in, first out.
    expect(shown(win1)).toBe('safe-A');
  });
});

describe("Safe owner's retries against a page's job", () => {
  test('each retry waits behind the page job; a backstop ends only itself; a cancel in the panel only itself', async () => {
    jest.useFakeTimers();
    const page = await coreJob(win1);
    // The step's job lives a minute (the core's `expires_in_ms`), so main's
    // backstop ends it well before the page's.
    const step = chromeSafeStep(win1, 'retry-1', 60_000);
    await tick();
    expect(shown(win1)).toBe(page.jobId);
    // A further retry while it is open: refused.
    const busy = chromeSafeStep(win1, 'retry-x');
    await tick();
    expect(busy.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.BUSY });

    // Main's backstop ends the waiting step alone.
    jest.advanceTimersByTime(60_000);
    await tick(12);
    expect(step.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.TIMEOUT });
    expect(mockPhone.result).toHaveBeenCalledWith(
      { job: 'safe-retry-1', sender: panelOf(win1).contentsId, error: { code: REMOTE_ERROR_CODES.TIMEOUT } },
      null
    );
    expect(page.state.done).toBe(false);
    expect(shown(win1)).toBe(page.jobId);
    expect(sentTo(win1, 'phone:abort')).toEqual([{ jobId: 'safe-retry-1' }]);

    // The window opens one new step, which again waits behind the page job.
    const again = chromeSafeStep(win1, 'retry-2');
    await tick();
    expect(again.ran).toHaveBeenCalled();
    expect(shown(win1)).toBe(page.jobId);

    respond(win1, { jobId: page.jobId, result: '0xsig' });
    await tick();
    expect(shown(win1)).toBe('safe-retry-2');
    const later = await coreJob(win1);
    expect(shown(win1)).toBe('safe-retry-2');
    // The user cancels it in the panel: only it settles, and the next shows.
    respond(win1, { jobId: 'safe-retry-2', error: { code: REMOTE_ERROR_CODES.USER_CANCELLED } });
    await tick();
    expect(again.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.USER_CANCELLED });
    expect(later.state.done).toBe(false);
    expect(shown(win1)).toBe(later.jobId);
  });
});

describe('account checks against a core job', () => {
  const CHECK = { walletIndex: null, address: '0xabc', method: 'personal_sign', params: ['0x01', '0xabc'], purpose: 'account-check' };

  test.each([
    ['a signing job', { method: 'message' }],
    ['a payment', { method: 'transaction' }],
    ["a Safe owner's job", 'safe'],
  ])('repeated checks while %s is open: one starts, the rest refused at once; the core job stays shown', async (_, kind) => {
    let core;
    if (kind === 'safe') {
      const step = chromeSafeStep(win1, 'owner');
      await tick();
      core = { jobId: step.jobId, state: step.state };
    } else {
      core = await coreJob(win1, kind);
    }
    const first = settled(bridge.requestAccountCheck(CHECK));
    const firstId = lastJobId(win1);
    const refused = [];
    for (let i = 0; i < 5; i += 1) refused.push(settled(bridge.requestAccountCheck(CHECK)));
    await tick();
    for (const one of refused) expect(one.error).toMatchObject({ code: REMOTE_ERROR_CODES.BUSY, requestDelivered: false });
    // No job started for them.
    expect(sentTo(win1, 'phone:job').filter((job) => job.purpose === 'account-check')).toHaveLength(1);
    expect(shown(win1)).toBe(core.jobId);
    expect(core.state.done).toBe(false);
    respond(win1, { jobId: core.jobId, result: '0xsig' });
    await tick();
    expect(shown(win1)).toBe(firstId);
    expect(first.done).toBe(false);
  });

  test("a second window's check is its own panel's", async () => {
    mockFocused = win1;
    settled(bridge.requestAccountCheck(CHECK));
    mockFocused = win2;
    const other = settled(bridge.requestAccountCheck(CHECK));
    await tick();
    expect(other.done).toBe(false);
    expect(sentTo(win2, 'phone:job')).toHaveLength(1);
  });
});

describe('connect against another job', () => {
  test.each([
    ['a signing job', 'core'],
    ["main's account check", 'check'],
  ])('while %s is open, connect jobs started, replaced and cancelled settle only themselves', async (_, kind) => {
    let other;
    if (kind === 'core') {
      other = await coreJob(win1);
    } else {
      const state = settled(
        bridge.requestAccountCheck({ walletIndex: null, address: '0xabc', method: 'personal_sign', params: [], purpose: 'account-check' })
      );
      other = { jobId: lastJobId(win1), state };
    }
    const first = settled(bridge.requestConnect(win1));
    const firstId = lastJobId(win1);
    expect(shown(win1)).toBe(other.jobId);
    // A second call ends the first.
    const second = settled(bridge.requestConnect(win1));
    const secondId = lastJobId(win1);
    await tick();
    expect(first.error).toMatchObject({ code: REMOTE_ERROR_CODES.USER_CANCELLED });
    expect(sentTo(win1, 'phone:abort')).toEqual([{ jobId: firstId }]);
    expect(shown(win1)).toBe(other.jobId);
    // The cancel ends only the connect job.
    expect(bridge.cancelConnect(win1.id)).toBe(true);
    await tick();
    expect(second.error).toMatchObject({ code: REMOTE_ERROR_CODES.USER_CANCELLED });
    expect(other.state.done).toBe(false);
    expect(shown(win1)).toBe(other.jobId);
    // One left open shows once the other job ends.
    const third = settled(bridge.requestConnect(win1));
    const thirdId = lastJobId(win1);
    expect(shown(win1)).toBe(other.jobId);
    respond(win1, { jobId: other.jobId, result: '0xsig' });
    await tick();
    expect(shown(win1)).toBe(thirdId);
    expect(third.done).toBe(false);
    expect(secondId).not.toBe(thirdId);
  });
});

describe('connecting: the chrome\'s call, its answer and its cancel', () => {
  const connectFrom = (win) => mockIpc.handle['remote-signer:connect']({ sender: win.webContents });

  test("the phone's accounts, checked, checksummed and without repeats, go to the chrome that asked", async () => {
    const answer = connectFrom(win1);
    const jobId = lastJobId(win1);
    expect(sentTo(win1, 'phone:job').at(-1)).toMatchObject({ kind: 'connect', method: 'eth_requestAccounts', params: [] });
    respond(win1, {
      jobId,
      result: ['0xabc0000000000000000000000000000000000001', '0xABC0000000000000000000000000000000000001', '0x00000000000000000000000000000000000000aa'],
    });
    const { getAddress } = require('ethers');
    await expect(answer).resolves.toEqual({
      accounts: [getAddress('0xabc0000000000000000000000000000000000001'), getAddress('0x00000000000000000000000000000000000000aa')],
    });
  });

  test.each([
    ['not an array', '0xabc0000000000000000000000000000000000001'],
    ['empty', []],
    ['21 entries', Array.from({ length: 21 }, (_, i) => '0x' + String(i).padStart(40, '0'))],
    ['an entry not 20 bytes', ['0xabc']],
    ['an entry not hex', ['0x' + 'zz'.repeat(20)]],
    ['an entry not a string', [42]],
  ])('an answer %s is REMOTE_BAD_RESPONSE, with no account', async (_, result) => {
    const answer = connectFrom(win1);
    respond(win1, { jobId: lastJobId(win1), result });
    const reply = await answer;
    expect(reply).toEqual({ error: expect.objectContaining({ code: REMOTE_ERROR_CODES.BAD_RESPONSE }) });
    expect(reply.accounts).toBeUndefined();
  });

  test("another window's call and cancel touch neither this window's panel nor its job", async () => {
    const mine = settled(connectFrom(win1));
    const myJob = lastJobId(win1);
    mockIpc.on['remote-signer:connect-cancel']({ sender: win2.webContents });
    await tick();
    expect(mine.done).toBe(false);
    connectFrom(win2);
    await tick();
    expect(mine.done).toBe(false);
    expect(sentTo(win1, 'phone:job').map((job) => job.jobId)).toEqual([myJob]);
    // Its own cancel ends it.
    mockIpc.on['remote-signer:connect-cancel']({ sender: win1.webContents });
    await tick();
    expect(mine.value).toEqual({ error: expect.objectContaining({ code: REMOTE_ERROR_CODES.USER_CANCELLED }) });
  });

  test("a sender that isn't a window's chrome gets no connect job", async () => {
    await expect(mockIpc.handle['remote-signer:connect']({ sender: { id: 999 } })).resolves.toEqual({
      error: expect.objectContaining({ code: REMOTE_ERROR_CODES.NO_UI }),
    });
    expect(panels.sent).toEqual([]);
  });

  test("the connect session's URI never goes to the chrome", async () => {
    const answer = connectFrom(win1);
    const jobId = lastJobId(win1);
    const drawn = await mockIpc.handle['phone:qr'](fromPanel(win1), { jobId, uri: 'openlv://abcdef@1?k=secret' });
    expect(drawn.bridgeUrl).toBe('https://bridge.freedom.baby/#openlv://abcdef@1?k=secret');
    respond(win1, { jobId, result: ['0xabc0000000000000000000000000000000000001'] });
    await answer;
    expect(win1.webContents.send).not.toHaveBeenCalled();
    expect(JSON.stringify(await answer)).not.toContain('openlv://');
  });
});

describe('the connect answer main keeps for the add (design 0012, "One scan")', () => {
  const PHONE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const SECOND = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const connected = async (win, result = [PHONE.toLowerCase(), SECOND]) => {
    const answer = mockIpc.handle['remote-signer:connect']({ sender: win.webContents });
    respond(win, { jobId: lastJobId(win), result });
    return answer;
  };
  // An add whose write succeeds: the address the write was given, or null
  // when the answer names none (REMOTE_ADDRESS_UNPROVEN, nothing written).
  const take = (windowId, address) =>
    bridge.addFromConnectAnswer(windowId, address, async (answered) => answered).catch((err) => {
      if (err.code === REMOTE_ERROR_CODES.ADDRESS_UNPROVEN) return null;
      throw err;
    });
  const writeFailed = () => Object.assign(new Error('The core is restarting'), { code: 'core_unavailable' });

  test("an address of the window's answer, in any case, is taken once, as the phone answered it", async () => {
    await connected(win1);
    await expect(take(win1.id, SECOND.toLowerCase())).resolves.toBe(SECOND);
    // Used up: it added one account.
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
  });

  test("an address not in the answer, another window's answer, and no window take nothing", async () => {
    await connected(win1);
    const { Wallet } = require('ethers');
    const write = jest.fn(async (answered) => answered);
    for (const [windowId, address] of [
      [win1.id, Wallet.createRandom().address],
      [win1.id, 42],
      [win2.id, PHONE],
      [null, PHONE],
    ]) {
      await expect(bridge.addFromConnectAnswer(windowId, address, write)).rejects.toMatchObject({
        code: REMOTE_ERROR_CODES.ADDRESS_UNPROVEN,
      });
    }
    // Nothing was written, and none of those used it.
    expect(write).not.toHaveBeenCalled();
    await expect(take(win1.id, PHONE)).resolves.toBe(PHONE);
  });

  test('it lasts 10 minutes, and a clock set back before it ends it', async () => {
    jest.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    await connected(win1);
    jest.advanceTimersByTime(10 * 60 * 1000 - 1);
    await expect(take(win1.id, PHONE)).resolves.toBe(PHONE);

    await connected(win1);
    jest.advanceTimersByTime(10 * 60 * 1000);
    await expect(take(win1.id, PHONE)).resolves.toBeNull();

    await connected(win1);
    jest.setSystemTime(Date.now() - 1);
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
  });

  test('a failed write keeps it: the retry adds with the same answer, no new connect job', async () => {
    await connected(win1);
    const jobs = panels.of(panelOf(win1), 'phone:job').length;
    const write = jest.fn().mockRejectedValueOnce(writeFailed()).mockImplementation(async (answered) => ({ address: answered }));

    await expect(bridge.addFromConnectAnswer(win1.id, PHONE, write)).rejects.toMatchObject({ code: 'core_unavailable' });
    // The retry, the chrome's pick in another case: the phone's own form again.
    await expect(bridge.addFromConnectAnswer(win1.id, PHONE.toLowerCase(), write)).resolves.toEqual({ address: PHONE });
    expect(write.mock.calls).toEqual([[PHONE], [PHONE]]);
    expect(panels.of(panelOf(win1), 'phone:job')).toHaveLength(jobs);
    // Used up by the write that succeeded.
    await expect(take(win1.id, SECOND)).resolves.toBeNull();
  });

  test('after a failed write, its 10 minutes still count from the phone\'s answer', async () => {
    jest.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    await connected(win1);
    jest.advanceTimersByTime(10 * 60 * 1000 - 2);
    await expect(
      bridge.addFromConnectAnswer(win1.id, PHONE, async () => {
        throw writeFailed();
      })
    ).rejects.toMatchObject({ code: 'core_unavailable' });
    jest.advanceTimersByTime(1);
    await expect(take(win1.id, PHONE)).resolves.toBe(PHONE);

    await connected(win1);
    jest.advanceTimersByTime(10 * 60 * 1000 - 1);
    await expect(
      bridge.addFromConnectAnswer(win1.id, PHONE, async () => {
        throw writeFailed();
      })
    ).rejects.toMatchObject({ code: 'core_unavailable' });
    jest.advanceTimersByTime(1);
    // Expired: refused, nothing written.
    const write = jest.fn(async (answered) => answered);
    await expect(bridge.addFromConnectAnswer(win1.id, PHONE, write)).rejects.toMatchObject({
      code: REMOTE_ERROR_CODES.ADDRESS_UNPROVEN,
    });
    expect(write).not.toHaveBeenCalled();
  });

  test('while a write waits, the answer adds nothing else; a new connect job or the panel going meanwhile drops it for good', async () => {
    await connected(win1);
    let fail;
    const first = bridge.addFromConnectAnswer(
      win1.id,
      PHONE,
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(writeFailed());
        })
    );
    const second = jest.fn(async (answered) => answered);
    await expect(bridge.addFromConnectAnswer(win1.id, SECOND, second)).rejects.toMatchObject({
      code: REMOTE_ERROR_CODES.ADDRESS_UNPROVEN,
    });
    await expect(bridge.addFromConnectAnswer(win1.id, PHONE, second)).rejects.toMatchObject({
      code: REMOTE_ERROR_CODES.ADDRESS_UNPROVEN,
    });
    expect(second).not.toHaveBeenCalled();
    // A new connect job starts while the write waits: the write then fails,
    // and the old answer stays gone.
    const next = mockIpc.handle['remote-signer:connect']({ sender: win1.webContents });
    fail();
    await expect(first).rejects.toMatchObject({ code: 'core_unavailable' });
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
    mockIpc.on['remote-signer:connect-cancel']({ sender: win1.webContents });
    await next;

    // The panel goes while a write waits.
    await connected(win1);
    const pending = bridge.addFromConnectAnswer(
      win1.id,
      PHONE,
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(writeFailed());
        })
    );
    await panels.gone(panelOf(win1));
    fail();
    await expect(pending).rejects.toMatchObject({ code: 'core_unavailable' });
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
  });

  test("a write that succeeds after a new connect answer came keeps the new one", async () => {
    await connected(win1);
    let finish;
    const first = bridge.addFromConnectAnswer(
      win1.id,
      PHONE,
      (answered) =>
        new Promise((resolve) => {
          finish = () => resolve(answered);
        })
    );
    await connected(win1, [SECOND]);
    finish();
    await expect(first).resolves.toBe(PHONE);
    await expect(take(win1.id, SECOND)).resolves.toBe(SECOND);
  });

  test('a new connect job drops it as it starts, and a failed one keeps none', async () => {
    await connected(win1);
    const next = mockIpc.handle['remote-signer:connect']({ sender: win1.webContents });
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
    respond(win1, { jobId: lastJobId(win1), result: ['0xabc'] });
    await expect(next).resolves.toEqual({ error: expect.objectContaining({ code: REMOTE_ERROR_CODES.BAD_RESPONSE }) });
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
    // A connect job cancelled keeps none either.
    await connected(win1);
    const cancelled = mockIpc.handle['remote-signer:connect']({ sender: win1.webContents });
    mockIpc.on['remote-signer:connect-cancel']({ sender: win1.webContents });
    await cancelled;
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
  });

  test("its window's panel going (the window closed, or its renderer gone) drops it; another window's stays", async () => {
    await connected(win1);
    await connected(win2);
    await panels.gone(panelOf(win1));
    await expect(take(win1.id, PHONE)).resolves.toBeNull();
    await expect(take(win2.id, PHONE)).resolves.toBe(PHONE);
  });
});

describe('the sender checks', () => {
  test("a job's answer from the chrome, a page or another window's panel is ignored; its own panel's settles it", async () => {
    const job = await coreJob(win1);
    panelOf(win2);
    for (const sender of [win1.webContents, { id: 31 }, { id: panelOf(win2).contentsId }]) {
      mockIpc.on['phone:response']({ sender }, { jobId: job.jobId, result: '0xforged' });
      await expect(mockIpc.handle['phone:request-sent']({ sender }, { jobId: job.jobId })).resolves.toEqual({ allowed: false });
    }
    await tick();
    expect(job.state.done).toBe(false);
    expect(mockPhone.result).not.toHaveBeenCalled();
    expect(mockPhone.sent).not.toHaveBeenCalled();
    respond(win1, { jobId: job.jobId, result: '0xsig' });
    await tick();
    expect(job.state.value).toBe('0xsig');
    expect(mockPhone.result).toHaveBeenCalledWith({ job: job.jobId, sender: panelOf(win1).contentsId, result: '0xsig' });
  });

  test('phone:qr: refused for a job not open in that panel, a URI not openlv://, and one over 2,048 characters', async () => {
    const job = await coreJob(win1);
    const qr = (win, payload) => mockIpc.handle['phone:qr'](win ? fromPanel(win) : { sender: win1.webContents }, payload);
    panelOf(win2);
    await expect(qr(win2, { jobId: job.jobId, uri: 'openlv://a@1' })).resolves.toEqual({ error: 'not-open' });
    await expect(qr(null, { jobId: job.jobId, uri: 'openlv://a@1' })).resolves.toEqual({ error: 'not-open' });
    await expect(qr(win1, { jobId: 'no-such-job', uri: 'openlv://a@1' })).resolves.toEqual({ error: 'not-open' });
    // 2,049 characters: one over.
    for (const uri of ['https://evil.example/#openlv://a', 'openlv://', 'openlv://a b', 42, 'openlv://' + 'a'.repeat(2040)]) {
      await expect(qr(win1, { jobId: job.jobId, uri })).resolves.toEqual({ error: 'bad-uri' });
    }
    // 2,048 characters: drawn.
    const ok = await qr(win1, { jobId: job.jobId, uri: 'openlv://' + 'a'.repeat(2039) });
    expect(ok.bridgeUrl).toBe('https://bridge.freedom.baby/#openlv://' + 'a'.repeat(2039));
    expect(ok.dataUrl).toMatch(/^data:image\/png;base64,/);
  });

  test("the core's target is the panel's id, never the chrome's", async () => {
    await coreJob(win1);
    expect(mockPhone.job.mock.calls[0][0].target).toBe(panelOf(win1).contentsId);
    expect(mockPhone.job.mock.calls[0][0].target).not.toBe(win1.webContents.id);
    expect(win1.webContents.send).not.toHaveBeenCalled();
  });
});

describe('lifecycle: the panel gone ends every job of it at once', () => {
  test('a core job through endCoreJob (NO_UI), a payment that may have left unknown, a check and a connect call NO_UI', async () => {
    jest.useFakeTimers();
    const signing = await coreJob(win1);
    mockPhone.job.mockImplementationOnce(async () => ({
      job: 'pay-1',
      expires_in_ms: 300_000,
      request: { method: 'eth_sendTransaction', params: [{ to: '0xdef' }] },
    }));
    const payment = await coreJob(win1, { method: 'transaction' });
    await mockIpc.handle['phone:request-sent'](fromPanel(win1), { jobId: 'pay-1' });
    const check = settled(
      bridge.requestAccountCheck({ walletIndex: null, address: '0xabc', method: 'personal_sign', params: [], purpose: 'account-check' })
    );
    const connect = settled(mockIpc.handle['remote-signer:connect']({ sender: win1.webContents }));
    await tick();
    mockPhone.result.mockClear();
    // The core's answer to main's end of a payment that may have left: unknown.
    const answers = mockPhone.result.getMockImplementation();
    mockPhone.result.mockImplementation(async (params, caller) =>
      params.job === 'pay-1' ? { outcome: 'unknown' } : answers(params, caller)
    );

    await panels.gone(panelOf(win1));
    await tick(12);
    expect(signing.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.NO_UI });
    expect(payment.state.error).toMatchObject({ code: REMOTE_ERROR_CODES.OUTCOME_UNKNOWN, requestDelivered: true });
    expect(check.error).toMatchObject({ code: REMOTE_ERROR_CODES.NO_UI });
    expect(connect.value).toEqual({ error: expect.objectContaining({ code: REMOTE_ERROR_CODES.NO_UI }) });
    // The core told of each of its own jobs, as main's own end.
    expect(mockPhone.result.mock.calls.map(([params, caller]) => [params.job, params.error.code, caller]).sort()).toEqual([
      [signing.jobId, REMOTE_ERROR_CODES.NO_UI, null],
      ['pay-1', REMOTE_ERROR_CODES.NO_UI, null],
    ]);
    // Their backstops are cleared: nothing more happens at five minutes.
    mockPhone.result.mockClear();
    jest.advanceTimersByTime(600_000);
    await tick();
    expect(mockPhone.result).not.toHaveBeenCalled();
    expect(bridge.openJobsForTests()).toEqual([]);
    // The caps are free again: the next job gets a new panel.
    const next = settled(
      bridge.requestAccountCheck({ walletIndex: null, address: '0xabc', method: 'personal_sign', params: [], purpose: 'account-check' })
    );
    await tick();
    expect(next.done).toBe(false);
  });
});

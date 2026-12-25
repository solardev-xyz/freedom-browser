'use strict';

const { SwarmStorageController, setupRequestFor } = require('./swarm-storage-controller');
const { validateOperationInput, OPERATIONS } = require('../automation/contract/operations');

function fakeSetup({ phases = [], armResult, account = { walletAddress: '0x' + '1'.repeat(40) }, outcomes = {}, node = { status: 'running', registryMode: 'bundled' } } = {}) {
  let operation = null;
  let step = 0;
  const svc = {
    armed: [],
    outcomeOf: jest.fn((id) => outcomes[id] ?? null),
    getState: jest.fn(() => {
      if (operation && step < phases.length) {
        const next = phases[step++];
        operation = next === null ? null : { ...operation, ...next };
      }
      return { operation, account, node: typeof node === 'function' ? node() : node };
    }),
    arm: jest.fn((request, { sender }) => {
      svc.armed.push({ request, sender });
      if (armResult) return armResult;
      operation = { id: 7, kind: request.kind, phase: 'quoting' };
      return { ok: true, state: { operation } };
    }),
    seed(op) {
      operation = op;
    },
  };
  return svc;
}

function controllerWith(svc, { chrome = { id: 'chrome-1' }, windowId = 3, recordPurchase } = {}) {
  return new SwarmStorageController({
    recordPurchase,
    getSetupService: () => svc,
    chromeOf: (id) => (id === 3 ? chrome : null),
    windowIdOf: () => windowId,
    pollMs: 1,
    waitMs: 1_000,
  });
}

describe('swarm_storage', () => {
  test('a buy arms Freedom\'s storage setup in the conversation window\'s chrome, which asks in its panel', async () => {
    const svc = fakeSetup({
      phases: [{ phase: 'quoting' }, { phase: 'approving' }, { phase: 'executing' }, { phase: 'done', result: { batchId: 'b'.repeat(64) } }],
    });
    const result = await controllerWith(svc).request({ action: 'buy', planId: 'starter' });
    expect(svc.armed).toEqual([{ request: { kind: 'buy', planId: 'starter' }, sender: { id: 'chrome-1' } }]);
    expect(result).toEqual({
      action: 'buy',
      operationId: 7,
      kind: 'buy',
      phase: 'done',
      state: 'done',
      outcome: 'done',
      result: { batchId: 'b'.repeat(64) },
      transactions: [],
    });
  });

  // Round 28: what stopped a request, each with its account, as Setup lists it.
  test('a request stopped by open payments says which, each with its account', async () => {
    const open = [{ id: 'deposit|run:1|#1', kind: 'deposit', amountPlur: '1000000000000000', amountWei: null, at: 1, hash: '0x' + '7'.repeat(64), sent: true, kept: false, wallet: '0x' + '2'.repeat(40), chequebook: '0x' + '3'.repeat(40) }];
    const svc = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'failed', outcome: 'nothing-sent', blocked: true, open, error: 'A top-up your node started is waiting for confirmation. Nothing was sent for this purchase.' } } });
    expect(await controllerWith(svc).request({ action: 'deposit', amountPlur: '10000000000000000' })).toMatchObject({ state: 'failed', blockedBy: open });
  });

  // Round 29: a request refused at once on open payments carries them too.
  test('a request refused at once on open payments carries each, with its account, in the error details', async () => {
    const open = [{ id: 'swap|run:1|#2', kind: 'swap', amountPlur: null, amountWei: '432000000000000000', at: 1, hash: null, sent: false, kept: false, wallet: '0x' + '2'.repeat(40), chequebook: null }];
    const svc = fakeSetup({ armResult: { ok: false, blocked: true, error: 'A top-up your node started is waiting for confirmation.', open } });
    await expect(controllerWith(svc).request({ action: 'deposit', amountPlur: '10000000000000000' })).rejects.toMatchObject({ details: { blockedBy: open } });
  });

  // Round 28: a done result's own transactions reach the Agent too.
  test('a done result carries its own transactions', async () => {
    const tx = { kind: 'deposit', amount: '10000000000000000', hash: '0x' + '7'.repeat(64), wallet: '0x' + '2'.repeat(40), chequebook: '0x' + '3'.repeat(40), sent: true, state: 'landed' };
    const svc = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'done', outcome: 'done', result: { deposit: true }, transactions: [tx] } } });
    expect(await controllerWith(svc).request({ action: 'deposit', amountPlur: '10000000000000000' })).toMatchObject({ state: 'done', transactions: [tx] });
  });

  // Round 36: a figure handed to the Agent can't be withdrawn from its
  // reply, so it gets none: the publishing setup shows the amount and
  // address while they hold, following main.
  test('a node wallet short of xDAI: the Agent is told to pay in the publishing setup, with no figure or address of its own', async () => {
    const QUOTED = '0x' + '2'.repeat(40);
    const quote = { walletAddress: QUOTED, sufficientFunds: false, xdaiToSendWei: '100000000000000000', send: { display: '0.1', wei: '100000000000000000' } };
    for (const account of [null, { walletAddress: '0x' + '1'.repeat(40) }]) {
      const svc = fakeSetup({ account, phases: [{ phase: 'awaiting-funds', payable: true, quote }] });
      const answer = await controllerWith(svc).request({ action: 'buy', depth: 20, days: 30 });
      expect(answer).toMatchObject({ state: 'awaiting_funds', payIn: 'publishing-setup' });
      for (const field of ['walletAddress', 'sendXdai', 'sendWei']) expect(answer).not.toHaveProperty(field);
      expect(JSON.stringify(answer)).not.toMatch(/0\.1|100000000000000000|2222/);
    }
    const svc = fakeSetup({ phases: [{ phase: 'awaiting-funds', payable: true, quote }] });
    await controllerWith(svc).request({ action: 'buy', depth: 20, days: 30 });
    expect(svc.armed[0].request).toEqual({ kind: 'buy', depth: 20, days: 30 });
  });

  test("where to send xDAI is said only for a figure main calls payable: never for a wallet that isn't the vault's own key (round 15)", async () => {
    const quote = { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '100000000000000000', send: { display: '0.1', wei: '100000000000000000' } };
    const svc = fakeSetup({ phases: [{ phase: 'awaiting-funds', payable: false, quote }] });
    const held = await controllerWith(svc).request({ action: 'buy', depth: 20, days: 30 });
    expect(held).toMatchObject({ state: 'held' });
    expect(held).not.toHaveProperty('walletAddress');
    expect(held).not.toHaveProperty('sendXdai');
  });

  test('round 17, B3: a hold while quoting is said at once, with its reason, not after the whole wait; the tool says to tell the user, never to ask for xDAI then', async () => {
    const notice = 'Unlock your wallet so Freedom can check that this node pays into your own wallet. The payment is asked for then.';
    // Held from the first look, and for ever after: the answer comes on the first poll.
    const svc = fakeSetup({ phases: Array.from({ length: 50 }, () => ({ phase: 'quoting', withheld: 'locked', notice })) });
    const controller = new SwarmStorageController({ getSetupService: () => svc, chromeOf: () => ({ id: 'chrome-1' }), windowIdOf: () => 3, pollMs: 1, waitMs: 60_000 });
    const answer = await controller.request({ action: 'buy', depth: 20, days: 30 });
    // Said on the first look, not after more polls.
    expect(svc.getState.mock.calls.length).toBeLessThanOrEqual(2);
    expect(answer).toMatchObject({ state: 'held', withheld: 'locked', notice });
    for (const field of ['walletAddress', 'sendXdai', 'sendWei']) expect(answer).not.toHaveProperty(field);
    // An uncovered figure with no reason or notice still says something.
    const bare = fakeSetup({ phases: Array.from({ length: 5 }, () => ({ phase: 'awaiting-funds', payable: false, quote: { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '1', send: { display: '0.1', wei: '1' } } })) });
    const said = await controllerWith(bare).request({ action: 'buy', depth: 20, days: 30 });
    expect(said).toMatchObject({ state: 'held', notice: expect.stringMatching(/before it asks for any payment/) });
    const { TOOL_SPECS } = require('./pi-browser-tools');
    const tool = TOOL_SPECS.find((spec) => spec.operation === 'swarm_storage');
    const held = tool.description.indexOf('held means');
    expect(held).toBeGreaterThan(-1);
    expect(held).toBeLessThan(tool.description.indexOf('awaiting_funds'));
    expect(tool.description).toMatch(/never ask for xDAI then/);
  });

  test('round 19: stopping the wait answers for its own purchase: one another window put up since is never paired with it', async () => {
    const controller = new AbortController();
    const svc = fakeSetup({ phases: [{ phase: 'quoting' }], outcomes: { 7: { id: 7, kind: 'buy', phase: 'failed', error: 'refused', outcome: 'nothing-sent' } } });
    const realGet = svc.getState;
    let calls = 0;
    svc.getState = jest.fn(() => {
      calls += 1;
      const state = realGet();
      // Replaced by another window's deposit between polls; the Agent is stopped then.
      if (calls >= 2) {
        controller.abort();
        return { ...state, operation: { id: 8, kind: 'deposit', phase: 'awaiting-funds', payable: true, quote: { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '1', send: { display: '0.1', wei: '1' } } } };
      }
      return state;
    });
    const answer = await new SwarmStorageController({ getSetupService: () => svc, chromeOf: () => ({ id: 'chrome-1' }), windowIdOf: () => 3, pollMs: 1, waitMs: 60_000 }).request({ action: 'buy', depth: 20, days: 30 }, { signal: controller.signal });
    expect(answer).toMatchObject({ operationId: 7, kind: 'buy', state: 'failed' });
    expect(JSON.stringify(answer)).not.toMatch(/deposit|walletAddress/);
  });

  // Round 24: main's outcome, one of three, is what the Agent is told.
  test('round 20: a purchase cancelled after a payment may have gone out says so in the one sentence, never "nothing was sent"', async () => {
    // A failure carries its own transactions too (round 27).
    const failedTx = { kind: 'swap', amount: '432000000000000000', hash: '0x' + '8'.repeat(64), wallet: '0x' + '2'.repeat(40), chequebook: null, sent: true, state: 'waiting' };
    const failing = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'buy', phase: 'failed', outcome: 'may-have-gone-out', error: 'Buying storage: your node reported an error. A payment for this purchase may have gone out.', transactions: [failedTx] } } });
    expect(await controllerWith(failing).request({ action: 'buy', planId: 'starter' })).toMatchObject({ state: 'failed', outcome: 'may-have-gone-out', transactions: [failedTx] });
    // With its own transaction, as main composed it (round 27).
    const tx = { kind: 'deposit', amount: '10000000000000000', hash: '0x' + '7'.repeat(64), wallet: '0x' + '2'.repeat(40), chequebook: '0x' + '3'.repeat(40), sent: true, state: 'reverted' };
    const svc = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'cancelled', outcome: 'may-have-gone-out', transactions: [tx] } } });
    const answer = await controllerWith(svc).request({ action: 'deposit', amountPlur: '10000000000000000' });
    expect(answer).toEqual({ action: 'deposit', operationId: 7, kind: 'deposit', phase: 'cancelled', state: 'cancelled', outcome: 'may-have-gone-out', message: 'The purchase was rejected or cancelled. A payment for this purchase may have gone out.', transactions: [tx] });
  });

  test('round 20: "nothing was sent" only for a purchase main says sent nothing; with no outcome said, never', async () => {
    const unsent = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'cancelled', outcome: 'nothing-sent' } } });
    await expect(controllerWith(unsent).request({ action: 'deposit', amountPlur: '10000000000000000' })).rejects.toMatchObject({ code: 'USER_CANCELLED', message: 'The purchase was rejected or cancelled. Nothing was sent for this purchase.', details: { operationId: 7, outcome: 'nothing-sent' } });
    const unknown = fakeSetup({ phases: [null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'cancelled' } } });
    const answer = await controllerWith(unknown).request({ action: 'deposit', amountPlur: '10000000000000000' });
    expect(answer).toMatchObject({ state: 'cancelled', outcome: 'may-have-gone-out' });
    // A failure with no outcome said is never "nothing sent" either.
    const bare = fakeSetup({ phases: [{ phase: 'failed' }] });
    await expect(controllerWith(bare).request({ action: 'buy', planId: 'starter' })).resolves.toMatchObject({ state: 'failed', outcome: 'may-have-gone-out', error: 'A payment for this purchase may have gone out.' });
  });

  test('where to send xDAI is said only while Freedom runs the node: never for one it does not, in the answer or a status read (#1571)', async () => {
    const quote = { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '100000000000000000', send: { display: '0.1', wei: '100000000000000000' } };
    for (const node of [
      { status: 'running', registryMode: 'external' },
      { status: 'running', registryMode: 'reused' },
      { status: 'running', registryMode: 'none' },
      // Freedom's own node stopping, before its registry clears (round 14).
      { status: 'stopping', registryMode: 'bundled' },
      { status: 'stopped', registryMode: 'bundled' },
    ]) {
      const svc = fakeSetup({ phases: [{ phase: 'awaiting-funds', payable: true, quote }], node });
      const answer = await controllerWith(svc).request({ action: 'buy', depth: 20, days: 30 });
      expect(answer).toMatchObject({ state: 'held' });
      expect(answer).not.toHaveProperty('walletAddress');
      const status = await controllerWith(svc).request({ action: 'status' });
      expect(status).toMatchObject({ state: 'held' });
      expect(status).not.toHaveProperty('sendXdai');
    }
  });

  test('a rejection in the panel, which drops the operation, is a cancellation: nothing was spent', async () => {
    const svc = fakeSetup({ phases: [{ phase: 'approving' }, null], outcomes: { 7: { id: 7, kind: 'deposit', phase: 'cancelled', outcome: 'nothing-sent' } } });
    await expect(controllerWith(svc).request({ action: 'deposit', amountPlur: '10000000000000000' })).rejects.toMatchObject({
      code: 'USER_CANCELLED',
    });
  });

  test('a result dismissed from the screen between two polls is still that result, never "nothing was spent"', async () => {
    const done = { id: 7, kind: 'buy', phase: 'done', result: { batchId: 'e'.repeat(64) } };
    const svc = fakeSetup({ phases: [{ phase: 'executing' }, null], outcomes: { 7: done } });
    await expect(controllerWith(svc).request({ action: 'buy', planId: 'starter' })).resolves.toMatchObject({
      state: 'done',
      result: { batchId: 'e'.repeat(64) },
    });
    // No record of how it ended: unknown, and the Agent is told to check before buying again.
    const unknown = fakeSetup({ phases: [{ phase: 'executing' }, null] });
    await expect(controllerWith(unknown).request({ action: 'buy', planId: 'starter' })).resolves.toMatchObject({
      state: 'unknown',
      outcome: 'unknown',
      message: expect.stringContaining('before buying again'),
    });
    // Each case names its own check: the list misses a resize's new depth and
    // knows nothing of a deposit.
    const { message } = await controllerWith(fakeSetup({ phases: [{ phase: 'executing' }, null] })).request({
      action: 'buy',
      planId: 'starter',
    });
    // Missing history, said as that: what the lists show now, and that
    // nothing there says which purchase paid for what (round 25).
    expect(message).toMatch(/^Freedom no longer has this purchase's result, so it can't say what it paid\./);
    expect(message).toContain('neither says which purchase paid for what');
  });

  test('a failure is reported as failed, with its error', async () => {
    const svc = fakeSetup({ phases: [{ phase: 'failed', error: 'Not enough xBZZ. Nothing was sent for this purchase.', outcome: 'nothing-sent' }] });
    await expect(controllerWith(svc).request({ action: 'extend', batchId: 'c'.repeat(64), days: 30 })).resolves.toMatchObject({
      state: 'failed',
      outcome: 'nothing-sent',
      error: 'Not enough xBZZ. Nothing was sent for this purchase.',
    });
    expect(svc.armed[0].request).toEqual({ kind: 'extend', batchId: 'c'.repeat(64), days: 30, depth: null });
  });

  test('never replaces a purchase already under way, which the user may be deciding', async () => {
    const svc = fakeSetup();
    svc.seed({ id: 2, kind: 'buy', phase: 'approving' });
    await expect(controllerWith(svc).request({ action: 'buy', planId: 'plus' })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    expect(svc.arm).not.toHaveBeenCalled();
  });

  test('with no window of the conversation to ask in, nothing is armed', async () => {
    const svc = fakeSetup();
    await expect(controllerWith(svc, { windowId: null }).request({ action: 'buy', planId: 'plus' })).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(svc.arm).not.toHaveBeenCalled();
  });

  test('a request the setup refuses is an invalid argument', async () => {
    const svc = fakeSetup({ armResult: { ok: false, error: 'Choose a size from the list.' } });
    await expect(controllerWith(svc).request({ action: 'buy', depth: 40, days: 30 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'Choose a size from the list.',
    });
  });

  test('on a Swarm node Freedom does not run, a purchase is unavailable, and nothing is asked (#1571)', async () => {
    const error = "Freedom doesn't buy storage or top up a Swarm node it doesn't run.";
    const svc = fakeSetup({ armResult: { ok: false, error, managedOutside: true } });
    for (const input of [{ action: 'buy', depth: 20, days: 30 }, { action: 'deposit' }]) {
      await expect(controllerWith(svc).request(input)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE', message: error });
    }
  });

  test('status reports the current purchase without arming anything', async () => {
    const svc = fakeSetup();
    svc.seed({ id: 4, kind: 'deposit', phase: 'executing' });
    await expect(controllerWith(svc).request({ action: 'status' })).resolves.toEqual({
      action: 'status',
      operationId: 4,
      kind: 'deposit',
      phase: 'executing',
      state: 'in_progress',
    });
    expect(svc.arm).not.toHaveBeenCalled();
  });

  // Round 30: a warning of an earlier buy that may have paid rides on the
  // status, as main words it, so the Agent relays it before another buy.
  test("status carries main's warning of an earlier buy that may have paid", async () => {
    const warning = "A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch.";
    const svc = { getState: () => ({ operation: null, node: { status: 'running', registryMode: 'bundled' }, readiness: { unresolvedPurchase: warning } }), arm: jest.fn() };
    await expect(controllerWith(svc).request({ action: 'status' })).resolves.toEqual({ action: 'status', state: 'none', unresolvedPurchase: warning });
    svc.getState = () => ({ operation: null, node: { status: 'running', registryMode: 'bundled' }, readiness: { unresolvedPurchase: null } });
    await expect(controllerWith(svc).request({ action: 'status' })).resolves.toEqual({ action: 'status', state: 'none' });
    expect(svc.arm).not.toHaveBeenCalled();
  });

  test('setupRequestFor maps each action to the setup service\'s request', () => {
    expect(setupRequestFor({ action: 'extend', batchId: 'a', depth: 22 })).toEqual({
      kind: 'extend',
      batchId: 'a',
      days: 0,
      depth: 22,
    });
    expect(setupRequestFor({ action: 'deposit', amountPlur: '5' })).toEqual({ kind: 'deposit', amountPlur: '5' });
  });

  test('the contract checks the shape before anything runs', () => {
    expect(validateOperationInput(OPERATIONS.SWARM_STORAGE, { action: 'buy', depth: 20, days: 30 })).toEqual({
      action: 'buy',
      depth: 20,
      days: 30,
    });
    expect(() => validateOperationInput(OPERATIONS.SWARM_STORAGE, { action: 'buy' })).toThrow(/planId, or a depth and days/);
    expect(() => validateOperationInput(OPERATIONS.SWARM_STORAGE, { action: 'spend' })).toThrow(/action must be one of/);
    expect(() => validateOperationInput(OPERATIONS.SWARM_STORAGE, { action: 'deposit', amountPlur: '-1' })).toThrow(/amountPlur/);
    expect(() => validateOperationInput(OPERATIONS.SWARM_STORAGE, { action: 'extend', days: 30 })).toThrow(/batchId/);
  });
});

describe('swarm_storage hands a bought batch to publishing (Codex on #1565)', () => {
  test('a buy is recorded for the conversation that armed it when it ends, even after the call returned; a status read records nothing', async () => {
    const recordPurchase = jest.fn();
    let ended;
    const svc = fakeSetup({ phases: [{ phase: 'awaiting-funds', quote: null }] });
    svc.onOperationEnd = (listener) => {
      ended = listener;
    };
    const controller = controllerWith(svc, { recordPurchase });
    await controller.request({ action: 'buy', planId: 'starter' }, { conversationId: 'conversation_one' });
    expect(recordPurchase).not.toHaveBeenCalled();
    // Another conversation reads status: nothing recorded for it.
    await controller.request({ action: 'status' }, { conversationId: 'conversation_two' });
    // Funded later, finished and dismissed with no call watching: still recorded for its own conversation.
    ended({ id: 7, kind: 'buy', phase: 'done', result: { batchId: 'C'.repeat(64) } });
    expect(recordPurchase).toHaveBeenCalledTimes(1);
    expect(recordPurchase).toHaveBeenCalledWith('conversation_one', 'c'.repeat(64));
    // An operation nobody armed through the Agent (the sidebar's) is no conversation's.
    ended({ id: 99, kind: 'buy', phase: 'done', result: { batchId: 'D'.repeat(64) } });
    expect(recordPurchase).toHaveBeenCalledTimes(1);
  });
});

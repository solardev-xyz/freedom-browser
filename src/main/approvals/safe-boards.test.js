// The Safe signing boards main runs in the approvals document (freedom-core
// design 0011, APS-3b): each board action through a decision in the panel,
// main's own view of the board (never the message session's token), and
// each decision's invocation answered once the step it started is done.

const { createSafeBoards, boardChoices, STEPS } = require('./safe-boards');
const { createExecutionHolds } = require('../wallet/safe/execution-holds');
const { createAccountResolve } = require('../wallet/account-resolve');
const { getIcapAddress } = require('ethers');
const { derivedAddress, fakeAccountsCore, metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');
const kinds = require('../../renderer/approvals/approvals-kinds.js');

const SAFE = '0x3333333333333333333333333333333333333333';
const OWNER_A = '0x1111111111111111111111111111111111111111';
const OWNER_B = '0x2222222222222222222222222222222222222222';
const OWNER_C = '0x4444444444444444444444444444444444444444';
const TO = '0x5555555555555555555555555555555555555555';
const SAFE_INDEX = 1000;
const WINDOW = 3;
const HASH_A = `0x${'aa'.repeat(32)}`;
const HASH_B = `0x${'cc'.repeat(32)}`;
const TX_A = { to: TO, value: 400000000000000000n, data: '0xABCD', operation: 0, nonce: 7 };
const TX_B = { to: OWNER_C, value: 9000000000000000000n, data: '0x', operation: 0, nonce: 7 };

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const coded = (message, code) => Object.assign(new Error(message), { code });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/**
 * A Safe of three owners (a vault account, a Ledger, a phone), 2 of 3. Its
 * pending SafeTx has an identity (`hash`): a step naming another one is
 * refused, as `safe-transactions.js` refuses it.
 */
function backends({ threshold = 2 } = {}) {
  const state = {
    hash: HASH_A,
    txs: { [HASH_A]: TX_A, [HASH_B]: TX_B },
    holds: new Map(), // owner -> a device wait, until resolved
    signed: new Set(),
    vaultSigns: true,
    unlocked: true,
    pending: true,
    superseded: false,
    signFails: new Map(), // owner -> error, once
    safeConfirms: [], // the SafeTx confirmed again: [windowId, safeIndex, call]
    safeConfirmAnswer: true,
    confirmedWith: [], // [owner, token]: a signature with a new confirmation
    executeFails: [], // errors, in turn
    executed: [],
    executeHold: null, // a deferred the next execution waits on, once
    cancelled: [],
    swept: 0,
    signs: [],
    executorIndex: 0,
    // Each owner's row as the core's state gives it: its address as the
    // owner's record stores it.
    owners: [
      { index: 0, address: OWNER_A, type: 'mnemonic' },
      { index: 5, address: OWNER_B, type: 'ledger' },
      { index: 6, address: OWNER_C, type: 'remote' },
    ],
  };
  const snapshot = (extra = {}) => ({
    safeIndex: SAFE_INDEX,
    chainId: 100,
    safeTxHash: state.hash,
    threshold,
    collected: state.signed.size,
    owners: state.owners.map((owner) => ({ ...owner, signed: state.signed.has(owner.index) })),
    executorIndex: state.executorIndex,
    display: { site: 'bzz://evil', label: 'sending everything', amount: '1' },
    createdAt: 1,
    status: state.superseded ? 'superseded' : 'awaiting',
    ...extra,
  });
  const named = (hash) => {
    if (hash !== undefined && (!state.pending || hash !== state.hash)) {
      throw coded('This transaction was discarded or replaced', 'SAFE_DISCARDED');
    }
  };
  const sign = async (owner, hash) => {
    named(hash);
    state.signs.push(owner);
    if (owner === undefined) {
      state.swept += 1;
      if (state.unlocked && state.vaultSigns) state.signed.add(0);
      return snapshot();
    }
    const failure = state.signFails.get(owner);
    if (failure) {
      state.signFails.delete(owner);
      throw failure;
    }
    if (owner === 0 && !state.unlocked) throw coded('The vault is locked', 'VAULT_LOCKED');
    const signedOn = state.hash;
    const hold = state.holds.get(owner);
    if (hold) await hold.promise;
    // As signEntryOwner: a signature whose SafeTx was replaced is dropped.
    if (state.hash !== signedOn) throw coded('discarded while signing', 'SAFE_DISCARDED');
    state.signed.add(owner);
    return snapshot();
  };
  const sends = {
    state: jest.fn(() => (state.pending ? snapshot() : null)),
    sign: jest.fn((safeIndex, owner, hash) => sign(owner, hash)),
    execute: jest.fn(async (safeIndex, options) => {
      named(options?.safeTxHash);
      state.executed.push(options);
      if (state.executeHold) {
        const hold = state.executeHold;
        state.executeHold = null;
        await hold.promise;
      }
      const failure = state.executeFails.shift();
      if (failure) throw failure;
      if (state.superseded) return snapshot();
      const out = { ...snapshot(), status: 'executed', executed: { hash: `0x${'bb'.repeat(32)}`, explorerUrl: 'https://x' } };
      state.pending = false;
      return out;
    }),
    cancel: jest.fn(async (safeIndex, hash) => {
      named(hash);
      state.cancelled.push(state.hash);
      state.pending = false;
    }),
    // The SafeTx's call, and an owner's signature with a new confirmation's
    // approval (design 0012, APB-1c).
    call: jest.fn((safeIndex, hash) => (state.pending && hash === state.hash ? { tx: { to: SAFE, value: '0', data: '0x' }, chainId: 100 } : null)),
    signConfirmed: jest.fn(async (safeIndex, owner, hash, token) => {
      state.confirmedWith.push([owner, token]);
      state.signFails.delete(owner);
      return sign(owner, hash);
    }),
    tx: jest.fn((safeIndex, hash) => {
      if (!state.pending || (hash !== undefined && hash !== state.hash)) return null;
      return state.txs[state.hash];
    }),
  };
  // The pending SafeTx discarded elsewhere (the chrome, another board) and
  // another started: B, with its own signatures.
  const replace = ({ signed = [] } = {}) => {
    state.hash = HASH_B;
    state.pending = true;
    state.superseded = false;
    state.signed = new Set(signed);
  };
  const messages = {
    state: jest.fn((safeIndex, token) =>
      state.pending && token === 'session-1'
        ? { ...snapshot(), kind: 'message', token, display: { kind: 'message', site: 'bzz://evil', method: 'personal_sign' } }
        : null
    ),
    sign: jest.fn((safeIndex, owner, token) => {
      if (token !== 'session-1') throw new Error('not your session');
      return sign(owner);
    }),
  };
  return { state, sends, messages, replace };
}

/** A panel: each prompt main shows, and the user's decisions on it. */
function panel() {
  const shown = [];
  const waiting = [];
  const ask = jest.fn(({ view, choices, released }) => {
    let settle;
    const decision = new Promise((resolve) => {
      settle = resolve;
    });
    const entry = { view, choices, released, settle, answered: false };
    released.then(() => {
      entry.answered = true;
    });
    shown.push(entry);
    waiting.push(entry);
    return decision;
  });
  const last = () => shown.at(-1);
  // As prompts.decide: the choices checked first.
  const decide = async (approve, raw = {}) => {
    const entry = waiting.shift();
    if (!approve) {
      entry.settle({ approve: false, choices: {} });
    } else {
      const checked = entry.choices(raw);
      if (!checked) throw new Error(`refused: ${JSON.stringify(raw)}`);
      entry.settle({ approve: true, choices: checked });
    }
    await flush();
    return entry;
  };
  const close = (reason) => waiting.shift()?.settle({ closed: reason });
  return { ask, shown, last, decide, close, waiting };
}

function setup(options = {}) {
  const { state, sends, messages, replace } = backends(options);
  const fees = [];
  const unlocks = [];
  const prompts = [];
  // The app's windows: open ones, and who hears each one's close.
  const windows = { open: new Set([WINDOW]), watchers: new Map() };
  const closeWindow = (windowId) => {
    windows.open.delete(windowId);
    for (const onClosed of windows.watchers.get(windowId) || []) onClosed();
    windows.watchers.delete(windowId);
    // As page-requests' forgetWindow: the window's own prompt closes.
    current.close('closed');
  };
  // The durable "Try again" record (execution-holds.js): its file and the
  // intent journal, which outlive the board service (`restart`).
  const disk = { file: null, unreadable: false, saveFails: false, journal: new Set(), journalFails: false };
  const holdsOn = () =>
    createExecutionHolds({
      store: {
        load: () => {
          if (disk.unreadable) throw new Error('EIO');
          return disk.file === null ? null : JSON.parse(disk.file);
        },
        save: (value) => {
          if (disk.saveFails) throw new Error('ENOSPC');
          disk.file = JSON.stringify(value);
        },
      },
      heldExecution: async (chainId, safeTxHash) => {
        if (disk.journalFails) throw new Error('the journal is not ready');
        return disk.journal.has(`${chainId}:${safeTxHash}`) ? { intentId: 'held' } : null;
      },
      log: { warn: () => {} },
    });
  // The wallet's accounts, as the identity core answers `accounts.resolve
  // {}` over its records (freedom-browser #1566): `state.records` holds
  // them, `state.meta` (SET_ASIDE) another file in their place, and
  // `state.accountsFail` a code the core's answer fails with.
  state.meta = null;
  state.records = [
    { index: 0, name: 'Main Wallet', address: OWNER_A, type: 'mnemonic' },
    { index: 5, name: 'Ledger 1', address: OWNER_B, type: 'ledger' },
    { index: 6, name: 'Phone', address: OWNER_C, type: 'remote' },
    { index: SAFE_INDEX, name: 'Team Safe', address: SAFE, type: 'safe' },
  ];
  state.accountsFail = null;
  const boardsWith = () => createSafeBoards({
    executionHolds: holdsOn(),
    resolveAccounts: async () => {
      const hook = state.beforeWallets;
      state.beforeWallets = null;
      if (hook) hook();
      // The vault's keys are the addresses its owners' records store (this
      // suite's vault), unless a test says a key is another (`state.keys`).
      const file = () => state.meta ?? metaOf(state.records);
      const core = fakeAccountsCore(file, {
        unlocked: state.unlocked,
        fail: state.accountsFail,
        derive: (index) =>
          state.keys?.[index] ??
          (Array.isArray(file()?.derivedWallets) ? file().derivedWallets.find((r) => r?.index === index)?.address : null) ??
          derivedAddress(index),
      });
      return createAccountResolve(core).resolveAll();
    },
    chainName: (id) => (id === 100 ? 'Gnosis Chain' : null),
    nativeSymbol: () => 'xDAI',
    sends,
    messages,
    walletPrompt: jest.fn((windowId, spec) => {
      prompts.push([windowId, spec.kind]);
      // The panel shows it (#1599: the board is open once one of its
      // prompts is shown).
      spec.onShown?.();
      return current.ask(spec);
    }),
    walletUnlock: jest.fn(async (windowId, view) => {
      unlocks.push([windowId, view]);
      if (state.unlockHold) await state.unlockHold.promise;
      if (state.unlockAnswer === false) return { approve: false, choices: {} };
      state.unlocked = true;
      return { approve: true, choices: {} };
    }),
    confirmSafeSend: jest.fn(async (windowId, safeIndex, call) => {
      state.safeConfirms.push([windowId, safeIndex, call]);
      return state.safeConfirmAnswer === false ? null : 'safe-send-token';
    }),
    confirmExecutorFee: jest.fn(async (windowId, offer) => {
      fees.push([windowId, offer]);
      if (state.feeHold) await state.feeHold.promise;
      return state.feeAnswer === false ? null : { confirmation: 'executor-token', gasLimit: offer.gasLimit, fees: { gasPrice: offer.gasPrice } };
    }),
    transferOf: require('./wallet-approvals').transferOf,
    watchWindow: jest.fn((windowId, onClosed) => {
      if (!windows.open.has(windowId)) return null;
      const watchers = windows.watchers.get(windowId) || new Set();
      watchers.add(onClosed);
      windows.watchers.set(windowId, watchers);
      return () => watchers.delete(onClosed);
    }),
  });
  let boards = boardsWith();
  // Main restarted: a new board service, the same core, file and journal.
  const restart = () => {
    boards = boardsWith();
    env.boards = boards;
  };
  const current = panel();
  // A page's context: its prompts go to the same panel; its vault unlock is a prompt too.
  const context = {
    requester: { window: WINDOW },
    prompt: jest.fn((spec) => {
      if (spec.kind === 'vault.unlock') {
        unlocks.push(['page', spec.view]);
        if (state.unlockAnswer === false) return Promise.resolve({ approve: false, choices: {} });
        state.unlocked = true;
        return Promise.resolve({ approve: true, choices: {} });
      }
      prompts.push(['page', spec.kind]);
      return current.ask(spec);
    }),
  };
  const env = { state, sends, messages, boards, panel: current, context, fees, unlocks, prompts, replace, windows, closeWindow, disk, restart };
  return env;
}

describe('a page\'s Safe message board', () => {
  test('main\'s view: the owners with main\'s names, the method; no token, no display, nothing the chrome said', async () => {
    const env = setup();
    env.state.unlocked = false;
    const run = env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' });
    await flush();
    const { view } = env.panel.last();
    expect(env.prompts).toEqual([['page', 'eth.safe_message']]);
    expect(view).toEqual({
      safe: { index: SAFE_INDEX, name: 'Team Safe', address: SAFE },
      threshold: 2,
      collected: 0,
      owners: [
        { index: 0, name: 'Main Wallet', address: OWNER_A, type: 'mnemonic', signed: false },
        { index: 5, name: 'Ledger 1', address: OWNER_B, type: 'ledger', signed: false },
        { index: 6, name: 'Phone', address: OWNER_C, type: 'remote', signed: false },
      ],
      notes: [],
      step: STEPS.COLLECT,
      error: null,
      method: 'personal_sign',
    });
    expect(JSON.stringify(env.panel.shown.map((entry) => entry.view))).not.toContain('session-1');
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'rejected' });
  });

  test('the sweep when it opens; an owner signed per decision; complete once the threshold is met', async () => {
    const env = setup();
    const run = env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' });
    await flush();
    // The free vault signature, swept as the board opens.
    expect(env.state.signs).toEqual([undefined]);
    expect(env.panel.last().view.collected).toBe(1);
    // Neither a signed owner nor a discard is a message board's choice.
    expect(env.panel.last().choices({ action: 'sign', owner: 0 })).toBeNull();
    expect(env.panel.last().choices({ action: 'discard' })).toBeNull();
    const decided = await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(await run).toEqual({ outcome: 'complete' });
    expect(env.state.signs).toEqual([undefined, 5]);
    // Answered once the signature is in.
    expect(decided.answered).toBe(true);
    expect(env.messages.sign).toHaveBeenCalledWith(SAFE_INDEX, 5, 'session-1');
  });

  test('a device declines: a note on its row, and the board again; the next owner signs', async () => {
    const env = setup();
    env.state.signFails.set(5, coded('Declined', 'LEDGER_USER_REJECTED'));
    env.state.signFails.set(6, coded('QR closed', 'REMOTE_USER_CANCELLED'));
    const run = env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' });
    await flush();
    const first = await env.panel.decide(true, { action: 'sign', owner: 5 });
    // The board shows again before the last decision is answered.
    expect(env.panel.shown).toHaveLength(2);
    expect(first.answered).toBe(true);
    expect(env.panel.last().view.notes).toEqual([{ owner: 5, note: 'declined', message: null }]);
    await env.panel.decide(true, { action: 'sign', owner: 6 });
    expect(env.panel.last().view.notes).toEqual([{ owner: 5, note: 'declined', message: null }]);
    env.state.signFails.set(5, new Error('Ledger not connected'));
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view.notes).toEqual([{ owner: 5, note: 'failed', message: 'Ledger not connected' }]);
    await env.panel.decide(true, { action: 'sign', owner: 6 });
    expect(await run).toEqual({ outcome: 'complete' });
  });

  test('a locked vault: the unlock asked in the panel, then the owner signs; refused, a note', async () => {
    const env = setup({ threshold: 1 });
    env.state.unlocked = false;
    env.state.unlockAnswer = false;
    const run = env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 0 });
    expect(env.unlocks).toEqual([['page', { reason: 'sign' }]]);
    expect(env.panel.last().view.notes).toEqual([{ owner: 0, note: 'locked', message: null }]);
    env.state.unlockAnswer = true;
    await env.panel.decide(true, { action: 'sign', owner: 0 });
    expect(await run).toEqual({ outcome: 'complete' });
  });

  test('the request ends while the board shows: closed, and nothing signed after', async () => {
    const env = setup();
    const run = env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' });
    await flush();
    env.panel.close('navigated');
    expect(await run).toEqual({ outcome: 'closed', reason: 'navigated' });
    expect(env.state.signs).toEqual([undefined]);
  });

  test('a session gone (cancelled elsewhere): nothing to show', async () => {
    const env = setup();
    env.state.pending = false;
    expect(await env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' })).toEqual({ outcome: 'gone' });
    expect(env.panel.shown).toEqual([]);
  });
});

describe('a Safe send\'s board, a page\'s or the wallet\'s own', () => {
  test('main\'s view: the SafeTx main holds, read from its data; the executor; never the stored display', async () => {
    const env = setup();
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    const { view } = env.panel.last();
    expect(env.prompts).toEqual([['page', 'eth.safe_send']]);
    expect(view).toMatchObject({
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      tx: { to: TO, value: '400000000000000000', data: '0xabcd' },
      transfer: null,
      // The account that pays, as the core resolves it: the vault's key.
      // The vault's key at 0, which this suite's vault holds at the
      // address its record stores.
      executor: { index: 0, name: 'Main Wallet', address: require('ethers').getAddress(OWNER_A) },
      step: STEPS.COLLECT,
    });
    expect(JSON.stringify(view)).not.toContain('sending everything');
    expect(Object.keys(view).sort()).toEqual(
      ['chain', 'collected', 'error', 'executor', 'notes', 'owners', 'safe', 'step', 'threshold', 'transfer', 'tx'].sort()
    );
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'parked' });
    expect(env.sends.cancel).not.toHaveBeenCalled();
  });

  test('an owner signed, the threshold met, executed: the outcome with its hash', async () => {
    const env = setup();
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(await run).toEqual({
      outcome: 'executed',
      safeTxHash: `0x${'aa'.repeat(32)}`,
      display: expect.any(Object),
      executed: { hash: `0x${'bb'.repeat(32)}`, explorerUrl: 'https://x' },
    });
    expect(env.state.executed).toEqual([{ safeTxHash: HASH_A }]);
  });

  test('the executor\'s fee: main\'s own offer asked in the panel\'s window, then executed with that confirmation', async () => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x6a76', gasLimit: '90000', gasPrice: '1000000000' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer, feeCheck: {} }));
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 6 });
    expect((await run).outcome).toBe('executed');
    expect(env.fees).toEqual([[WINDOW, offer]]);
    expect(env.state.executed).toEqual([
      { safeTxHash: HASH_A },
      { feeConfirmation: { confirmation: 'executor-token', gasLimit: '90000', fees: { gasPrice: '1000000000' } }, safeTxHash: HASH_A },
    ]);
  });

  test('the fee not confirmed: the board says so, and "try again" asks again', async () => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    const needs = () => Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer });
    env.state.executeFails.push(needs(), needs());
    env.state.feeAnswer = false;
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'fee', message: null } });
    // Signing isn't a choice once the threshold is met.
    expect(env.panel.last().choices({ action: 'sign', owner: 6 })).toBeNull();
    env.state.feeAnswer = true;
    await env.panel.decide(true, { action: 'retry' });
    expect((await run).outcome).toBe('executed');
    expect(env.fees).toHaveLength(2);
  });

  test('no funds: "try again" once funded; a locked vault asks for its unlock and executes', async () => {
    const env = setup();
    env.state.executeFails.push(coded('insufficient funds for gas', 'SAFE_NEEDS_FUNDS'), coded('locked', 'VAULT_LOCKED'));
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view).toMatchObject({
      step: STEPS.RETRY,
      error: { code: 'needs-funds', message: 'insufficient funds for gas' },
    });
    await env.panel.decide(true, { action: 'retry' });
    expect((await run).outcome).toBe('executed');
    expect(env.unlocks).toEqual([[WINDOW, { reason: 'send' }]]);
    expect(env.prompts.every(([windowId, kind]) => windowId === WINDOW && kind === 'wallet.safe_board')).toBe(true);
  });

  // Codex round 2 on #1563: a SafeTx at its threshold whose broadcast
  // failed, left with Leave, is never executed again by opening a board:
  // the next board, the wallet's or a page's, shows "Try again" first.
  test('a failed execution left with Leave: a new board shows "Try again" and executes only on it', async () => {
    const env = setup();
    env.state.executeFails.push(coded('Transaction not sent', 'NOT_SENT'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    // The owner's signature reaches the threshold: executed at once, as its
    // proposal's approval says, and its broadcast fails.
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: 'Transaction not sent' } });
    // Leave.
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });

    // Opened again: "Try again", with nothing executed.
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: 'Transaction not sent' } });
    // Left again: still nothing executed.
    await env.panel.decide(false);
    expect(await again).toEqual({ outcome: 'parked' });
    expect(env.sends.execute).toHaveBeenCalledTimes(1);

    // A page's board for the same SafeTx says the same.
    const page = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    // "Try again": executed, and the memory of the failure goes with it.
    await env.panel.decide(true, { action: 'retry' });
    expect((await page).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
  });

  // Codex round 3 on #1563, first case: the reopened wallet board's first
  // read fails, so it binds its SafeTx only on the next one. The check runs
  // with that hash, right before the execution the board would run.
  test("a first read that fails: the board binds its SafeTx late, and still shows \"Try again\"", async () => {
    const env = setup();
    env.state.executeFails.push(coded('Transaction not sent', 'NOT_SENT'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });

    let reads = 0;
    env.sends.refresh = jest.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('the core is busy');
    });
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: 'Transaction not sent' } });
    await env.panel.decide(true, { action: 'retry' });
    expect((await again).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
  });

  // Codex round 3 on #1563, second case: main restarts with the SafeTx
  // fully signed and its execution held in the journal. A new board service
  // knows nothing in memory: the journal, and main's mark, say "Try again".
  test('after a restart: an execution held in the journal, or main\'s mark alone, shows "Try again"', async () => {
    const env = setup();
    env.state.executeFails.push(coded('Transaction not sent', 'NOT_SENT'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    // Its bytes were committed before the broadcast failed: held.
    env.disk.journal.add(`100:${HASH_A}`);
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });

    // Restarted, the mark's file lost: the journal alone holds it.
    env.restart();
    env.disk.file = null;
    const page = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: null } });
    await env.panel.decide(false);
    expect(await page).toEqual({ outcome: 'parked' });
  });

  test('after a restart: an attempt that committed nothing, main\'s mark alone shows "Try again"', async () => {
    const env = setup();
    env.state.executeFails.push(coded('insufficient funds for gas', 'SAFE_NEEDS_FUNDS'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'needs-funds' } });
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });

    env.restart();
    const wallet = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'needs-funds', message: 'insufficient funds for gas' } });
    await env.panel.decide(true, { action: 'retry' });
    expect((await wallet).outcome).toBe('executed');
    // Executed: its mark goes with it.
    expect(JSON.parse(env.disk.file)).toEqual({});
  });

  test('a record main can\'t read is a "Try again", never an execution', async () => {
    const env = setup();
    env.state.signed.add(5);
    env.disk.unreadable = true;
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).not.toHaveBeenCalled();
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    await run;

    env.disk.unreadable = false;
    env.restart();
    env.disk.journalFails = true;
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).not.toHaveBeenCalled();
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(true, { action: 'retry' });
    expect((await again).outcome).toBe('executed');
  });

  // The proposal's approval still executes on its own, once: a SafeTx with
  // no attempt behind it, nothing held, executes at its threshold.
  test('nothing tried before: the threshold executes at once, as the proposal\'s approval says', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect((await run).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
  });

  // Codex round 3 on #1563, third case: the fee declined, or the unlock,
  // then Leave. The next board's quote passes the fee check on its own, or
  // the vault was unlocked elsewhere: still "Try again" first.
  test.each([
    ['the fee declined', 'fee'],
    ['the unlock declined', 'failed'],
  ])('%s, then Leave: a later board shows "Try again", even when nothing would stop it now', async (_label, shownCode) => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    if (shownCode === 'fee') {
      env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
      env.state.feeAnswer = false;
    } else {
      env.state.executeFails.push(coded('The vault is locked', 'VAULT_LOCKED'));
      env.state.unlockAnswer = false;
    }
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });
    expect(env.sends.execute).toHaveBeenCalledTimes(1);

    // Now nothing would stop an execution: the quote passes, the vault is open.
    env.state.feeAnswer = true;
    env.state.unlockAnswer = true;
    for (const reopen of [() => env.boards.openWalletBoard(WINDOW, SAFE_INDEX), () => (env.restart(), env.boards.openWalletBoard(WINDOW, SAFE_INDEX))]) {
      const run = reopen();
      await flush();
      expect(env.sends.execute).toHaveBeenCalledTimes(1);
      expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: shownCode, message: null } });
      await env.panel.decide(false);
      expect(await run).toEqual({ outcome: 'parked' });
    }
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'retry' });
    expect((await run).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
  });

  // Codex round 4 on #1563: a second board opened while the first one's
  // automatic attempt waits on its fee or its unlock waits its turn, then
  // finds that attempt's mark: it never executes on its own.
  test.each([
    ['the fee, a page board first', 'fee'],
    ['the unlock, the wallet board first', 'unlock'],
  ])('%s: a second board waits, then shows "Try again"', async (_label, kind) => {
    const env = setup();
    env.state.signed.add(5);
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    let first;
    let second;
    if (kind === 'fee') {
      env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
      env.state.feeAnswer = false;
      env.state.feeHold = deferred();
      first = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
      await flush();
      expect(env.fees).toHaveLength(1);
      second = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
      await flush();
      env.state.feeHold.resolve();
    } else {
      env.state.executeFails.push(coded('The vault is locked', 'VAULT_LOCKED'));
      env.state.unlockAnswer = false;
      env.state.unlockHold = deferred();
      first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
      await flush();
      expect(env.unlocks).toHaveLength(1);
      second = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
      await flush();
      env.state.unlockHold.resolve();
    }
    await flush();
    // The first board: its attempt stopped, "Try again"; Leave.
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });
    await flush();
    // The second, in its turn: the mark, so "Try again", nothing executed.
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(true, { action: 'retry' });
    expect((await second).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
  });

  // Codex round 5 on #1563: A's fee answered late, after A was discarded
  // and B marked: A's board writes nothing, so B's mark holds through a
  // restart, and B executes only on its "Try again".
  test("a late answer on a discarded SafeTx never writes over the next one's mark", async () => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
    env.state.feeAnswer = false;
    env.state.feeHold = deferred();
    const page = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
    await flush();
    const wallet = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    // The page signs: A at its threshold, its fee asked and left open.
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.fees).toHaveLength(1);
    // The wallet discards A, asked twice.
    await env.panel.decide(true, { action: 'discard' });
    await env.panel.decide(true, { action: 'discard' });
    expect(await wallet).toEqual({ outcome: 'discarded', safeTxHash: HASH_A });
    // B, fully signed: its unlock declined, then Leave.
    env.replace({ signed: [0, 5] });
    env.state.executeFails.push(coded('The vault is locked', 'VAULT_LOCKED'));
    env.state.unlockAnswer = false;
    const b = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    expect(await b).toEqual({ outcome: 'parked' });
    // A's fee, declined now: its board is gone, and writes nothing.
    env.state.feeHold.resolve();
    expect(await page).toEqual({ outcome: 'gone' });
    expect(env.sends.execute).toHaveBeenCalledTimes(2);

    env.state.unlockAnswer = true;
    env.restart();
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    await again;
  });

  test("an attempt main can't keep doesn't start on its own; \"Try again\" is the user's", async () => {
    const env = setup();
    env.state.signed.add(5);
    env.disk.saveFails = true;
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).not.toHaveBeenCalled();
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: null } });
    await env.panel.decide(true, { action: 'retry' });
    expect((await run).outcome).toBe('executed');
  });

  test('the attempt kept, its refusal not: after a restart, still "Try again"', async () => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
    env.state.feeAnswer = false;
    env.state.feeHold = deferred();
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    // The attempt was kept before it started; the fee's refusal can't be.
    env.disk.saveFails = true;
    env.state.feeHold.resolve();
    await flush();
    await env.panel.decide(false);
    expect(await first).toEqual({ outcome: 'parked' });
    env.disk.saveFails = false;
    env.state.feeAnswer = true;
    env.restart();
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(false);
    await again;
  });

  test('"Try again" keeps the mark until the SafeTx executes: a retry that fails, then a restart, still asks', async () => {
    const env = setup();
    env.state.executeFails.push(coded('Transaction not sent', 'NOT_SENT'), coded('Transaction not sent', 'NOT_SENT'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    // "Try again", its execution under way; only then the retry's own
    // failure can't be saved. The first failure's mark, kept through "Try
    // again", still holds; the old code cleared it at "Try again" (Codex
    // rounds 5 and 6 on #1563).
    const hold = deferred();
    env.state.executeHold = hold;
    const retrying = env.panel.decide(true, { action: 'retry' });
    await flush();
    expect(JSON.parse(env.disk.file)).toEqual({
      [`${SAFE_INDEX}:${HASH_A}`]: { safeTxHash: HASH_A, code: 'failed', message: 'Transaction not sent' },
    });
    env.disk.saveFails = true;
    hold.resolve();
    await retrying;
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
    await env.panel.decide(false);
    await first;
    env.disk.saveFails = false;
    env.restart();
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.sends.execute).toHaveBeenCalledTimes(2);
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    await env.panel.decide(true, { action: 'retry' });
    expect((await again).outcome).toBe('executed');
    expect(JSON.parse(env.disk.file)).toEqual({});
  });

  test('a discard, or another SafeTx pending, leaves no mark behind for the next one', async () => {
    const env = setup();
    env.state.executeFails.push(coded('Transaction not sent', 'NOT_SENT'));
    const first = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    await env.panel.decide(true, { action: 'discard' });
    await env.panel.decide(true, { action: 'discard' });
    expect(await first).toEqual({ outcome: 'discarded', safeTxHash: HASH_A });
    expect(JSON.parse(env.disk.file)).toEqual({});

    // A mark of A's, then B pending: B executes at its threshold, A's mark gone.
    env.disk.file = JSON.stringify({ [SAFE_INDEX]: { safeTxHash: HASH_A, code: 'failed', message: null } });
    env.restart();
    env.replace({ signed: [0] });
    const next = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect((await next).outcome).toBe('executed');
    expect(JSON.parse(env.disk.file)).toEqual({});
  });

  test('discard is its own choice, asked again; "keep" goes back to the board; the second press discards', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'discard' });
    expect(env.panel.last().view.step).toBe(STEPS.DISCARD);
    expect(env.sends.cancel).not.toHaveBeenCalled();
    // A signature isn't a choice while the discard is asked.
    expect(env.panel.last().choices({ action: 'sign', owner: 5 })).toBeNull();
    await env.panel.decide(false);
    expect(env.panel.last().view.step).toBe(STEPS.COLLECT);
    await env.panel.decide(true, { action: 'discard' });
    await env.panel.decide(true, { action: 'discard' });
    expect(await run).toEqual({ outcome: 'discarded', safeTxHash: `0x${'aa'.repeat(32)}` });
    expect(env.sends.cancel).toHaveBeenCalledWith(SAFE_INDEX, HASH_A);
  });

  test('a discard refused (a step still running): the board says why', async () => {
    const env = setup();
    env.sends.cancel.mockImplementationOnce(() => {
      throw coded('Wait for the current step to finish first', 'SAFE_BUSY');
    });
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'discard' });
    await env.panel.decide(true, { action: 'discard' });
    expect(env.panel.last().view).toMatchObject({ step: STEPS.RETRY, error: { code: 'failed', message: 'Wait for the current step to finish first' } });
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'parked' });
  });

  test('superseded: only its discard is offered', async () => {
    const env = setup();
    env.state.superseded = true;
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    // No sweep for a SafeTx that can't execute.
    expect(env.state.signs).toEqual([]);
    expect(env.panel.last().view.step).toBe(STEPS.SUPERSEDED);
    expect(env.panel.last().choices({ action: 'sign', owner: 5 })).toBeNull();
    expect(env.panel.last().choices({ action: 'retry' })).toBeNull();
    await env.panel.decide(true, { action: 'discard' });
    await env.panel.decide(true, { action: 'discard' });
    expect((await run).outcome).toBe('discarded');
  });

  test('the wallet\'s board: one at a time per Safe, in a window', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(await env.boards.openWalletBoard(WINDOW, SAFE_INDEX)).toEqual({ outcome: 'open' });
    expect(await env.boards.openWalletBoard(null, SAFE_INDEX)).toEqual({ outcome: 'no-window' });
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'parked' });
    // Open again once it ended.
    const again = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    env.panel.close('closed');
    expect(await again).toEqual({ outcome: 'closed', reason: 'closed' });
  });
});

// Codex round 1 on #1214, finding 1: a send board's decision acts only on
// the SafeTx it showed.
// freedom-core design 0012, APB-1c: an owner with no Safe approval held asks
// for the SafeTx to be confirmed again, as the wallet's own, in the panel.
describe("a send board's owner with no Safe approval held", () => {
  // A Ledger owner (SAFE-3's PR 8) and a phone owner (the phone-owners
  // plan's P1) alike: main's approval record binds what either signs.
  test.each([
    ['a Ledger', 5],
    ['a phone', 6],
  ])('the SafeTx confirmed again in the window, then the owner (%s) signs with that confirmation', async (_label, owner) => {
    const env = setup();
    env.state.signFails.set(owner, coded('confirm again', 'SAFE_APPROVAL_NEEDED'));
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner });
    expect((await run).outcome).toBe('executed');
    expect(env.state.safeConfirms).toEqual([[WINDOW, SAFE_INDEX, { tx: { to: SAFE, value: '0', data: '0x' }, chainId: 100 }]]);
    expect(env.state.confirmedWith).toEqual([[owner, 'safe-send-token']]);
  });

  test.each([
    ['declined on the phone', 'REMOTE_USER_REJECTED', [{ owner: 6, note: 'declined', message: null }]],
    ['the QR closed', 'REMOTE_USER_CANCELLED', []],
    ['the phone silent', 'REMOTE_TIMEOUT', [{ owner: 6, note: 'failed', message: 'no answer' }]],
  ])("a phone owner's row (%s): its note, and the board again", async (_label, code, notes) => {
    const env = setup();
    env.state.signFails.set(6, coded(code === 'REMOTE_TIMEOUT' ? 'no answer' : code, code));
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 6 });
    await flush();
    expect(env.panel.last().view.notes).toEqual(notes);
    expect(env.state.signed.has(6)).toBe(false);
    await env.panel.decide(false);
    expect((await run).outcome).toBe('parked');
  });

  test('not confirmed: a note on the row, nothing signed', async () => {
    const env = setup();
    env.state.safeConfirmAnswer = false;
    env.state.signFails.set(5, coded('This request needs your confirmation again', 'SAFE_APPROVAL_NEEDED'));
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    await flush();
    expect(env.state.confirmedWith).toEqual([]);
    expect(env.panel.last().view.notes).toEqual([
      { owner: 5, note: 'failed', message: 'This request needs your confirmation again' },
    ]);
    await env.panel.decide(false);
    expect((await run).outcome).toBe('parked');
  });
});

describe('a send board is bound to the SafeTx it shows', () => {
  test('A discarded and B started while A shows: a stale owner choice signs nothing, and B is never executed or shown', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.panel.last().view).toMatchObject({ collected: 1, tx: { to: TO, data: '0xabcd' } });
    // B already holds its threshold: a choice that reached it would execute it.
    env.replace({ signed: [0, 6] });
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.state.signs).toEqual([undefined]);
    expect([...env.state.signed]).toEqual([0, 6]);
    expect(env.state.executed).toEqual([]);
    expect(env.panel.shown).toHaveLength(1);
    expect(await run).toEqual({ outcome: 'gone' });
    expect(env.state.hash).toBe(HASH_B);
  });

  test('the second discard press, after A was replaced by B: nothing discarded', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'discard' });
    expect(env.panel.last().view.step).toBe(STEPS.DISCARD);
    env.replace();
    await env.panel.decide(true, { action: 'discard' });
    expect(env.state.cancelled).toEqual([]);
    expect(env.state.pending).toBe(true);
    expect(await run).toEqual({ outcome: 'gone' });
  });

  test('"try again" after A was replaced by B at its threshold: B is not executed', async () => {
    const env = setup();
    env.state.executeFails.push(coded('insufficient funds for gas', 'SAFE_NEEDS_FUNDS'));
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.panel.last().view.step).toBe(STEPS.RETRY);
    env.replace({ signed: [0, 6] });
    await env.panel.decide(true, { action: 'retry' });
    // Only A's failed attempt: nothing executed for B.
    expect(env.state.executed).toEqual([{ safeTxHash: HASH_A }]);
    expect(env.state.pending).toBe(true);
    expect(await run).toEqual({ outcome: 'gone' });
  });

  test('a SafeTx replaced at its execution: the step names A, and B is refused', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    // The threshold reached by this signature; B in place as the execution runs.
    env.sends.execute.mockImplementationOnce(async (safeIndex, options) => {
      env.replace({ signed: [0, 6] });
      if (options.safeTxHash !== env.state.hash) throw coded('replaced', 'SAFE_DISCARDED');
      throw new Error('executed B');
    });
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.sends.execute).toHaveBeenCalledWith(SAFE_INDEX, { safeTxHash: HASH_A });
    expect(env.state.executed).toEqual([]);
    expect(await run).toEqual({ outcome: 'gone' });
  });

  test('the view and its counts from one entry: replaced while the view is made, the board ends unshown', async () => {
    const env = setup();
    env.state.beforeWallets = () => env.replace({ signed: [0, 5, 6] });
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.panel.shown).toEqual([]);
    expect(env.state.executed).toEqual([]);
    expect(await run).toEqual({ outcome: 'gone' });
  });

  test('a page\'s board shows only the SafeTx its request started', async () => {
    const env = setup();
    // A is pending; the page's request started B, which is gone already.
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_B });
    await flush();
    expect(env.panel.shown).toEqual([]);
    expect(env.state.signs).toEqual([]);
    expect(env.state.executed).toEqual([]);
    expect(await run).toEqual({ outcome: 'gone' });
  });

  test('every step names the SafeTx shown: the sweep, a signature, the execution', async () => {
    const env = setup();
    const run = env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A });
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect((await run).outcome).toBe('executed');
    expect(env.sends.sign.mock.calls).toEqual([
      [SAFE_INDEX, undefined, HASH_A],
      [SAFE_INDEX, 5, HASH_A],
    ]);
    expect(env.sends.tx.mock.calls.every(([, hash]) => hash === HASH_A)).toBe(true);
    expect(env.sends.execute).toHaveBeenCalledWith(SAFE_INDEX, { safeTxHash: HASH_A });
  });
});

// freedom-browser #1566, option B (Codex's fifth, sixth and eighth looks): a
// board's accounts are the identity core's (`accounts.resolve {}`,
// wallet/safe/safe-accounts.js). The Safe, an owner or the executor at an
// index two records name (the core's `duplicate`), a Safe's index that no
// Safe's record names, or an owner whose record no longer holds the address
// the Safe knows it by (the core's `recorded_address`), isn't one account
// Freedom can name: nothing is signed or executed. A message's board
// refuses; a send's offers only its discard, so its entry can still be
// discarded (the eighth look). Accounts the core can't read refuse either
// board, never a guess.
describe("a board's accounts, as the identity core reads them", () => {
  const UNKNOWN = { code: 'ACCOUNT_UNKNOWN' };
  // A send's board then offers only its discard; a message's refuses.
  const DISCARD_ONLY = 'discard only';
  const BOARDS = {
    "the wallet's board": (env) => env.boards.openWalletBoard(WINDOW, SAFE_INDEX),
    "a page's send board": (env) => env.boards.runSendBoard(env.context, { safeIndex: SAFE_INDEX, safeTxHash: HASH_A }),
    "a page's message board": (env) => env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' }),
  };
  const KINDS = { "the wallet's board": 'wallet.safe_board', "a page's send board": 'eth.safe_send' };
  const duplicateOwner = (state) => state.records.push({ index: 5, name: 'Another', address: TO, type: 'mnemonic' });
  const ownerMoved = (state) => {
    state.records = state.records.map((record) => (record.index === 6 ? { ...record, address: TO } : record));
  };
  const CASES = [
    ['an owner at an index two records name', duplicateOwner, DISCARD_ONLY],
    ['the Safe at an index two records name', (state) => state.records.push({ index: SAFE_INDEX, name: 'Other Safe', address: TO, type: 'safe' }), DISCARD_ONLY],
    [
      'the executor at an index two records name',
      (state) => {
        // An executor that owns nothing, so only its own index refuses.
        state.executorIndex = 7;
        state.records.push({ index: 7, name: 'Payer', address: TO, type: 'mnemonic' }, { index: 7, name: 'Another', address: SAFE, type: 'mnemonic' });
      },
      DISCARD_ONLY,
    ],
    ['an owner whose record holds another address now', ownerMoved, DISCARD_ONLY],
    [
      'an owner no longer in the wallet',
      (state) => {
        state.records = state.records.filter((record) => record.index !== 6);
      },
      DISCARD_ONLY,
    ],
    [
      "the Safe's index no Safe's record now",
      (state) => {
        state.records = state.records.map((record) => (record.index === SAFE_INDEX ? { ...record, type: 'mnemonic' } : record));
      },
      DISCARD_ONLY,
    ],
    ["the wallet's accounts the core can't read", (state) => (state.accountsFail = 'storage'), UNKNOWN],
    ['a reply too large to say', (state) => (state.accountsFail = 'state_unknown'), UNKNOWN],
    ['a vault-meta.json the core set aside', (state) => (state.meta = SET_ASIDE), UNKNOWN],
    // Before the metadata handoff the core's own error goes on as it is.
    ['the core before the metadata handoff', (state) => (state.accountsFail = 'not_moved'), { code: 'not_moved' }],
  ];
  /** The panel's own check of a board's view (approvals-kinds.js): a page's names its tab's guest. */
  const fits = (kind, view) =>
    kinds.checkMessage({
      handle: 'c'.repeat(64),
      revision: 1,
      guest: kind.startsWith('wallet.') ? null : 1,
      kind,
      site: { key: 'freedom:wallet', label: 'Your wallet' },
      view,
    }).valid;
  const settled = (run) =>
    run.then(
      (outcome) => ({ outcome }),
      (error) => ({ error })
    );

  describe.each(Object.keys(BOARDS))('%s', (board) => {
    const message = board.includes('message');
    // A message has no executor to name.
    const cases = message ? CASES.filter(([label]) => !label.startsWith('the executor')) : CASES;
    test.each(cases)('%s: nothing signed or executed, even at its threshold', async (_label, change, expected) => {
      // None signed (the sweep would sign and show the board), one (the
      // sweep would meet the threshold) and two (at the threshold as it
      // opens: a send executes, a message completes, before any view).
      for (const signed of [[], [5], [0, 5]]) {
        const env = setup();
        change(env.state);
        env.state.signed = new Set(signed);
        const run = settled(BOARDS[board](env));
        await flush();
        if (expected === DISCARD_ONLY && !message) {
          // Only its discard (Codex's eighth look at #1566), in a view that
          // names none of the wallet's accounts, and fits the panel.
          expect(env.panel.shown).toHaveLength(1);
          const { view, choices } = env.panel.last();
          expect(view).toMatchObject({
            step: STEPS.CHANGED,
            changed: [],
            safe: { index: SAFE_INDEX, name: '', address: null },
            executor: null,
          });
          expect(view.owners.map((owner) => [owner.index, owner.name, owner.address])).toEqual([
            [0, '', OWNER_A],
            [5, '', OWNER_B],
            [6, '', OWNER_C],
          ]);
          expect(fits(KINDS[board], view)).toBe(true);
          expect(choices({ action: 'sign', owner: 6 })).toBeNull();
          expect(choices({ action: 'retry' })).toBeNull();
          expect(choices({ action: 'send' })).toBeNull();
          expect(choices({ action: 'discard' })).toEqual({ action: 'discard' });
          await env.panel.decide(false);
          expect(await run).toEqual({ outcome: { outcome: 'parked' } });
        } else {
          expect(await run).toEqual({ error: expect.objectContaining(expected === DISCARD_ONLY ? UNKNOWN : expected) });
          expect(env.panel.shown).toEqual([]);
        }
        expect(env.state.signs).toEqual([]);
        expect(env.sends.execute).not.toHaveBeenCalled();
        expect(env.unlocks).toEqual([]);
        expect(env.fees).toEqual([]);
      }
    });
  });

  // Codex's eighth look at #1566: an entry already pending stays
  // discardable, whatever became of its accounts.
  test.each(Object.keys(KINDS))("%s: its discard, asked again, discards the entry, even at its threshold", async (board) => {
    const env = setup();
    duplicateOwner(env.state);
    env.state.signed = new Set([0, 5]);
    const run = BOARDS[board](env);
    await flush();
    expect(env.panel.last().view.step).toBe(STEPS.CHANGED);
    await env.panel.decide(true, { action: 'discard' });
    expect(env.panel.last().view.step).toBe(STEPS.DISCARD);
    expect(fits(KINDS[board], env.panel.last().view)).toBe(true);
    await env.panel.decide(true, { action: 'discard' });
    expect(await run).toEqual({ outcome: 'discarded', safeTxHash: HASH_A });
    expect(env.state.cancelled).toEqual([HASH_A]);
    expect(env.state.signs).toEqual([]);
    expect(env.sends.execute).not.toHaveBeenCalled();
  });

  // Codex's eighth look at #1566: the core gives each owner's address as its
  // record stores it (bare hex, or ICAP, are valid), and the resolver its
  // `recorded_address`, checksummed. The same address in both forms is the
  // same owner: the board shows the core's checksummed form, and an
  // execution its threshold allows goes on.
  test.each([
    ['without 0x', OWNER_C.slice(2)],
    ['as ICAP', getIcapAddress(OWNER_C)],
  ])("an owner's address stored %s, in its record and the Safe's state: the board shows it checksummed, and executes", async (_label, stored) => {
    const env = setup();
    env.state.records = env.state.records.map((record) => (record.index === 6 ? { ...record, address: stored } : record));
    env.state.owners = env.state.owners.map((owner) => (owner.index === 6 ? { ...owner, address: stored } : owner));
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    const { view } = env.panel.last();
    expect(view.owners.map((owner) => [owner.name, owner.address])).toEqual([
      ['Main Wallet', OWNER_A],
      ['Ledger 1', OWNER_B],
      ['Phone', OWNER_C],
    ]);
    expect(fits('wallet.safe_board', view)).toBe(true);
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect((await run).outcome).toBe('executed');
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
  });

  // Codex's eighth look at #1566: a choice made on a view, after the user's
  // wait, checks the accounts again right before the owner signs.
  describe.each([
    ["a page's message board", 'message'],
    ["the wallet's board", 'send'],
  ])('%s', (_label, kind) => {
    test.each([
      ['named twice', duplicateOwner],
      ['holding another address', ownerMoved],
    ])('an owner\'s account %s while the board shows: the chosen owner signs nothing', async (_change, change) => {
      // 2 of 3: the sweep signs the vault owner, and the Ledger's signature would meet the threshold.
      const env = setup();
      const open =
        kind === 'message'
          ? () => env.boards.runMessageBoard(env.context, { safeIndex: SAFE_INDEX, token: 'session-1' })
          : () => env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
      const run = settled(open());
      await flush();
      expect(env.panel.shown).toHaveLength(1);
      expect(env.state.signs).toEqual([undefined]);
      change(env.state);
      await env.panel.decide(true, { action: 'sign', owner: 5 });
      // The sweep's alone: the Ledger was never asked.
      expect(env.state.signs).toEqual([undefined]);
      if (kind === 'message') {
        expect(await run).toEqual({ error: expect.objectContaining(UNKNOWN) });
        expect(env.panel.shown).toHaveLength(1);
      } else {
        expect(env.panel.last().view.step).toBe(STEPS.CHANGED);
        await env.panel.decide(false);
        expect(await run).toEqual({ outcome: { outcome: 'parked' } });
      }
      expect(env.sends.execute).not.toHaveBeenCalled();
    });
  });

  test("the executor's fee confirmed while an owner's account came to be named twice: nothing executed, only the discard offered", async () => {
    const env = setup();
    env.state.signed = new Set([0, 5]);
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
    env.state.feeHold = deferred();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.fees).toHaveLength(1);
    duplicateOwner(env.state);
    env.state.feeHold.resolve();
    await flush();
    // The fee's own attempt alone: the confirmed fee executes nothing.
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.panel.last().view.step).toBe(STEPS.CHANGED);
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'parked' });
  });

  // Codex's ninth look at #1566: after the fee's approval, a second record
  // at the Safe's index (the right one first) and `safe.pending` failing
  // once. The SafeTx last read is still the board's, but its accounts are
  // checked only on a state read again: the board ends with the read's
  // error, and nothing executes a second time.
  test.each(Object.keys(KINDS))("%s: the executor's fee confirmed, then the board's state unreadable while the Safe came to be named twice: the board refuses, nothing executed again", async (board) => {
    const env = setup();
    env.state.signed = new Set([0, 5]);
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
    env.state.feeHold = deferred();
    const run = settled(BOARDS[board](env));
    await flush();
    expect(env.fees).toHaveLength(1);
    env.state.records.push({ index: SAFE_INDEX, name: 'Other Safe', address: TO, type: 'safe' });
    let reads = 0;
    env.sends.refresh = jest.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('the core is busy');
    });
    env.state.feeHold.resolve();
    expect(await run).toEqual({ error: expect.objectContaining({ message: 'the core is busy' }) });
    expect(env.sends.refresh).toHaveBeenCalledTimes(1);
    expect(env.sends.execute).toHaveBeenCalledTimes(1);
    expect(env.state.executed).toEqual([{ safeTxHash: HASH_A }]);
    expect(env.panel.shown).toEqual([]);
  });
});

// Codex round 1 on #1214, finding 2: the wallet's board lives as long as its
// window.
describe('the wallet\'s board ends with its window', () => {
  test.each([
    ['a Ledger', 5],
    ['a phone', 6],
  ])('closed during %s\'s wait: the signature kept on its SafeTx, nothing asked or executed after', async (_label, owner) => {
    const env = setup();
    const device = deferred();
    env.state.holds.set(owner, device);
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner });
    env.closeWindow(WINDOW);
    // The user approves on the device as the window goes: the threshold met.
    device.resolve();
    expect(await run).toEqual({ outcome: 'closed', reason: 'closed' });
    expect(env.state.signed.has(owner)).toBe(true);
    expect(env.state.executed).toEqual([]);
    expect(env.state.pending).toBe(true);
    expect(env.panel.shown).toHaveLength(1);
    expect(env.windows.watchers.size).toBe(0);
  });

  test('closed during the unlock\'s wait: no vault signature made after, nothing executed', async () => {
    const env = setup({ threshold: 1 });
    env.state.unlocked = false;
    env.state.unlockHold = deferred();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 0 });
    expect(env.unlocks).toEqual([[WINDOW, { reason: 'sign' }]]);
    env.closeWindow(WINDOW);
    env.state.unlockHold.resolve();
    expect(await run).toEqual({ outcome: 'closed', reason: 'closed' });
    expect(env.state.signed.size).toBe(0);
    expect(env.state.executed).toEqual([]);
  });

  test('closed during the executor fee\'s wait: not executed with that fee', async () => {
    const env = setup();
    const offer = { executorIndex: 0, chainId: 100, to: SAFE, value: '0', data: '0x', gasLimit: '90000', gasPrice: '1' };
    env.state.executeFails.push(Object.assign(coded('needs confirmation', 'FEE_CHECK_NEEDS_CONFIRMATION'), { offer }));
    env.state.feeHold = deferred();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    await env.panel.decide(true, { action: 'sign', owner: 5 });
    expect(env.fees).toHaveLength(1);
    env.closeWindow(WINDOW);
    env.state.feeHold.resolve();
    expect(await run).toEqual({ outcome: 'closed', reason: 'closed' });
    // Only the attempt the fee check stopped.
    expect(env.state.executed).toEqual([{ safeTxHash: HASH_A }]);
  });

  test('a window closed already: no board, nothing swept', async () => {
    const env = setup();
    env.windows.open.delete(WINDOW);
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.state.signs).toEqual([]);
    expect(env.panel.shown).toEqual([]);
    expect(await run).toEqual({ outcome: 'no-window' });
  });

  test('a board that ended stops hearing its window', async () => {
    const env = setup();
    const run = env.boards.openWalletBoard(WINDOW, SAFE_INDEX);
    await flush();
    expect(env.windows.watchers.get(WINDOW).size).toBe(1);
    await env.panel.decide(false);
    expect(await run).toEqual({ outcome: 'parked' });
    expect(env.windows.watchers.get(WINDOW).size).toBe(0);
  });
});

describe('boardChoices: what a decision may choose, for the view main shows', () => {
  const view = (step, owners = [{ index: 1, signed: false }, { index: 2, signed: true }]) => ({ step, owners });
  test.each([
    ['send', view('collect'), { action: 'sign', owner: 1 }, { action: 'sign', owner: 1 }],
    ['send', view('collect'), { action: 'sign', owner: 2 }, null],
    ['send', view('collect'), { action: 'sign', owner: '1' }, null],
    ['send', view('collect'), { action: 'sign' }, null],
    ['send', view('collect'), { action: 'sign', owner: 1, approve: true }, null],
    ['send', view('collect'), { action: 'discard' }, { action: 'discard' }],
    ['send', view('collect'), { action: 'retry' }, null],
    ['send', view('retry'), { action: 'retry' }, { action: 'retry' }],
    ['send', view('discard'), { action: 'discard' }, { action: 'discard' }],
    ['send', view('collect'), {}, null],
    ['send', view('collect'), { action: 'execute' }, null],
    ['message', view('collect'), { action: 'discard' }, null],
    ['message', view('collect'), { action: 'sign', owner: 1 }, { action: 'sign', owner: 1 }],
  ])('%s %j: %j -> %j', (board, shown, raw, expected) => {
    expect(boardChoices(board, shown)(raw)).toEqual(expected);
  });
});

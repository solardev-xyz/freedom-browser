// The wallet's own approvals in the approvals document (freedom-core design
// 0011, APS-3): the chrome's `wallet:confirm-signing` for one of the
// wallet's kinds (and main's own Safe send, the SafeTx the core built) asks
// in the window's panel, with main's view of exactly the
// request the token binds, and is answered yes only on the user's approval
// there; a fee above the threshold is asked again in the panel itself.

const { createWalletApprovals, PROMPT_KINDS, REJECTED, NO_ACCOUNT, transferOf } = require('./wallet-approvals');
const kinds = require('../../renderer/approvals/approvals-kinds.js');

const ACTIVE = '0x1111111111111111111111111111111111111111';
const SAFE = '0x3333333333333333333333333333333333333333';
const TO = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'ab'.repeat(32)}`;
const WALLETS = [
  { index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' },
  { index: 1, name: 'Ledger', address: TO, type: 'ledger' },
  { index: 1000, name: 'Team Safe', address: SAFE, type: 'safe' },
];
const BELOW = { maxCost: '21000000000000', comparable: true, ratio: '1.0', above: false, oneEndpoint: false, basis: 'header', autoApprove: true };
const ABOVE = { ...BELOW, ratio: '4.5', above: true, autoApprove: false };

const SEND = { chainId: 100, to: TO, value: '1000000000000000000', data: '0x', gasLimit: '21000', maxFeePerGas: '1000000000', maxPriorityFeePerGas: '1000000' };
const PAYLOADS = {
  'wallet-send': [null, SEND],
  // The SafeTx the core built (safe/core-sends.js), its token's binding.
  'safe-send': [
    1000,
    {
      chainId: 100,
      safeTx: {
        to: TO,
        value: '0',
        data: '0x',
        operation: 0,
        safeTxGas: '0',
        baseGas: '0',
        gasPrice: '0',
        gasToken: '0x0000000000000000000000000000000000000000',
        refundReceiver: '0x0000000000000000000000000000000000000000',
        nonce: 3,
      },
      safeTxHash: HASH,
    },
  ],
  'intent-resend': [null, { intentId: 'intent-123', chainId: 100, sender: ACTIVE, nonce: 7, hash: HASH }],
  'intent-replace': [null, { intentId: 'intent-123', chainId: 100, sender: ACTIVE, nonce: 7, to: TO, value: '0', data: '0x', gasLimit: '21000', gasPrice: '3000000000' }],
  'intent-close': [null, { intentId: 'intent-123', chainId: 100, sender: ACTIVE, nonce: 7, hashes: [HASH] }],
};

// x402 (APS-5): main's token list, its reading of an entry and the paid
// URL's key, as the app's are.
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const X402_DEPS = {
  chainName: (chainId) => ({ 100: 'Gnosis Chain', 8453: 'Base' })[chainId] ?? null,
  nativeSymbol: (chainId) => ({ 100: 'xDAI', 8453: 'ETH' })[chainId] ?? null,
  tokenOf: (chainId, asset) => (chainId === 8453 && asset.toLowerCase() === USDC ? { symbol: 'USDC', decimals: 6, name: 'USD Coin' } : null),
  x402Tuple: (accept) =>
    typeof accept?.network === 'string' && accept.network.startsWith('eip155:')
      ? { chainId: Number(accept.network.slice(7)), asset: accept.asset.toLowerCase(), amount: accept.amount }
      : null,
  x402Origin: (url) => new URL(url).origin,
};

// The journal's entry for a resend, by default the very transaction asked
// about, with its fee: an ordinary payment's (a resend is asked only from
// a matching entry, Codex round 5 on #1563).
const echoEntry = async (intentId, payload) => ({
  intentId,
  hash: payload?.hash,
  sender: payload?.sender,
  context: { kind: 'wallet-send' },
  fields: { gasLimit: '21000', gasPrice: '1000000000' },
});

// Main's own metadata, read strictly: by default it lists no such address.
function setup({
  verdict = BELOW,
  atPress = [],
  wallets = async () => WALLETS,
  now = () => 0,
  heldIntent = echoEntry,
  localAccountByAddress = () => null,
} = {}) {
  const prompts = [];
  const decisions = [];
  const answers = [...atPress];
  const checkAtApproval = jest.fn(async (_tx, { acknowledged }) => {
    const next = answers.length ? answers.shift() : { ...verdict, askAgain: verdict.above && !acknowledged };
    return next;
  });
  const approvals = createWalletApprovals({
    walletPrompt: jest.fn(async (windowId, spec) => {
      prompts.push({ windowId, ...spec });
      const next = decisions.length ? decisions.shift() : { approve: true, choices: {} };
      // A decision may be the prompt's own behaviour, given its spec.
      return typeof next === 'function' ? next(spec) : next;
    }),
    chromeWindowOf: (contents) => (contents?.id >= 500 ? contents.id - 500 : null),
    getDerivedWallets: wallets,
    ...X402_DEPS,
    checkFees: jest.fn(async () => verdict),
    checkAtApproval,
    heldIntent,
    localAccountByAddress,
    now: () => now(),
  });
  return { approvals, prompts, decisions, checkAtApproval };
}

const chrome = { id: 501 };
const message = (kind, view) => ({ handle: 'c'.repeat(64), revision: 1, guest: null, kind, site: { key: 'freedom:wallet', label: 'Your wallet' }, view });

describe('the wallet kinds ask in the window\'s panel', () => {
  test.each(Object.keys(PAYLOADS))('%s: main\'s view fits its template\'s schema, and an approval says yes', async (kind) => {
    const env = setup();
    const [index, payload] = PAYLOADS[kind];
    const feeChecked = ['wallet-send', 'intent-replace'].includes(kind);
    expect(await env.approvals.confirm({ sender: chrome, kind, index: kind === 'wallet-send' ? 0 : index, payload, feeChecked })).toEqual({
      approved: true,
    });
    expect(env.prompts).toHaveLength(1);
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe(PROMPT_KINDS[kind]);
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    // Approve only: no choices.
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ feeAcknowledged: true })).toBeNull();
  });

  test('a rejection, or the prompt closing, says no; no window says no', async () => {
    const env = setup();
    env.decisions.push({ approve: false, choices: {} }, { closed: 'closed' });
    const [index, payload] = PAYLOADS['safe-send'];
    expect(await env.approvals.confirm({ sender: chrome, kind: 'safe-send', index, payload })).toEqual(REJECTED);
    expect(await env.approvals.confirm({ sender: chrome, kind: 'safe-send', index, payload })).toEqual(REJECTED);
    expect(await env.approvals.confirm({ sender: { id: 7 }, kind: 'safe-send', index, payload })).toMatchObject({ approved: false, code: 'NO_WINDOW' });
    await expect(env.approvals.confirm({ sender: chrome, kind: 'dapp-send', index, payload })).rejects.toThrow('not a wallet kind');
  });

  test('a fee above the threshold is asked again in the panel, and its second press confirms it', async () => {
    const env = setup({ verdict: ABOVE });
    const [, payload] = PAYLOADS['wallet-send'];
    expect(await env.approvals.confirm({ sender: chrome, kind: 'wallet-send', index: 0, payload, feeChecked: true })).toEqual({ approved: true });
    expect(env.prompts.map((p) => [p.view.feeCheck.above, p.view.feeAskAgain])).toEqual([
      [true, false],
      [true, true],
    ]);
    // The fee at each press: the first not acknowledged, the second so.
    expect(env.checkAtApproval.mock.calls.map(([, options]) => options)).toEqual([{ acknowledged: false }, { acknowledged: true }]);
  });

  test('a fee newly above at the press is asked again; one no longer above needs no second press', async () => {
    const newly = setup({ verdict: BELOW, atPress: [{ ...ABOVE, askAgain: true }, { ...ABOVE, askAgain: false }] });
    const [, payload] = PAYLOADS['intent-replace'];
    expect(await newly.approvals.confirm({ sender: chrome, kind: 'intent-replace', index: null, payload, feeChecked: true })).toEqual({ approved: true });
    expect(newly.prompts.map((p) => [p.view.feeCheck.above, p.view.feeAskAgain])).toEqual([
      [false, false],
      [true, true],
    ]);
    // Rejected at the second prompt: no.
    const declined = setup({ verdict: ABOVE });
    declined.decisions.push({ approve: true, choices: {} }, { approve: false, choices: {} });
    expect(await declined.approvals.confirm({ sender: chrome, kind: 'wallet-send', index: 0, payload: SEND, feeChecked: true })).toEqual(REJECTED);
  });

  test('a phone pays its own fee: no fee check, and the view says so', async () => {
    const env = setup();
    expect(await env.approvals.confirm({ sender: chrome, kind: 'wallet-send', index: 0, payload: SEND, feeChecked: false })).toEqual({ approved: true });
    expect(env.prompts[0].view.feeCheck).toBeNull();
  });
});

// Codex, #1210: the panel's invocation is answered once its decision is
// acted on, and a window's prompt has no request of its own to wait for.
describe('each decision is released once what it started is done', () => {
  const settledYet = async (promise) => {
    let settled = false;
    promise.then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    return settled;
  };

  test('an approval once the token is minted; a rejection at once; a fee asked again once main has its verdict', async () => {
    const env = setup();
    let releasedAtMint = null;
    const outcome = await env.approvals.confirm({ sender: chrome, kind: 'wallet-send', index: 0, payload: SEND, feeChecked: true }, async () => {
      releasedAtMint = await settledYet(env.prompts[0].released);
      return { token: 'token', expiresAt: 1 };
    });
    expect(outcome).toEqual({ token: 'token', expiresAt: 1, approved: true });
    expect(env.prompts[0].released).toBeInstanceOf(Promise);
    expect(releasedAtMint).toBe(false);
    expect(await settledYet(env.prompts[0].released)).toBe(true);

    const rejected = setup();
    rejected.decisions.push({ approve: false, choices: {} });
    const mint = jest.fn();
    expect(await rejected.approvals.confirm({ sender: chrome, kind: 'intent-close', index: null, payload: PAYLOADS['intent-close'][1] }, mint)).toEqual(REJECTED);
    expect(mint).not.toHaveBeenCalled();
    expect(await settledYet(rejected.prompts[0].released)).toBe(true);

    // A mint that throws is released all the same.
    const failing = setup();
    await expect(
      failing.approvals.confirm({ sender: chrome, kind: 'safe-send', index: 1000, payload: PAYLOADS['safe-send'][1] }, () => {
        throw new Error('mint failed');
      })
    ).rejects.toThrow('mint failed');
    expect(await settledYet(failing.prompts[0].released)).toBe(true);

    const twice = setup({ verdict: ABOVE });
    let firstReleasedAtSecond = null;
    expect(
      await twice.approvals.confirm({ sender: chrome, kind: 'wallet-send', index: 0, payload: SEND, feeChecked: true }, async () => {
        firstReleasedAtSecond = await settledYet(twice.prompts[0].released);
        return {};
      })
    ).toEqual({ approved: true });
    expect(twice.prompts).toHaveLength(2);
    expect(firstReleasedAtSecond).toBe(true);
  });
});

// Codex, #1210: a token that binds an account's index is asked for only
// with that account, as main's wallet list has it, in the panel.
describe('an index-bound kind whose account main can\'t show asks nothing', () => {
  test.each(['wallet-send', 'safe-send'])('%s: the wallet list unreadable, or no account at its index', async (kind) => {
    const [index, payload] = PAYLOADS[kind];
    const bound = kind === 'wallet-send' ? 0 : index;
    const feeChecked = kind !== 'safe-send';
    const unreadable = setup({
      wallets: async () => {
        throw new Error('vault meta unreadable');
      },
    });
    expect(await unreadable.approvals.confirm({ sender: chrome, kind, index: bound, payload, feeChecked })).toEqual(NO_ACCOUNT);
    expect(unreadable.prompts).toHaveLength(0);
    const notAList = setup({ wallets: async () => null });
    expect(await notAList.approvals.confirm({ sender: chrome, kind, index: bound, payload, feeChecked })).toEqual(NO_ACCOUNT);
    for (const missing of [7, null, '0', 1.5]) {
      const env = setup();
      expect(await env.approvals.confirm({ sender: chrome, kind, index: missing, payload, feeChecked })).toEqual(NO_ACCOUNT);
      expect(env.prompts).toHaveLength(0);
    }
    expect(NO_ACCOUNT).toMatchObject({ approved: false, code: 'ACCOUNT_UNKNOWN' });
  });

  // Codex round 8 on #1563: a list the core couldn't give is no answer.
  // Main's own metadata, read strictly, says whether the sender is an
  // account (labelled), has left the wallet (its address alone), or can't
  // be read (nothing asked).
  const rejected = async () => {
    throw new Error('the core is not running');
  };
  const MAIN_RECORD = { index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' };

  test("an intent's sender that has left the wallet: its metadata read and listing none, its address shows, as not in this wallet", async () => {
    const env = setup({ wallets: rejected, localAccountByAddress: () => null });
    const [, payload] = PAYLOADS['intent-close'];
    expect(await env.approvals.confirm({ sender: chrome, kind: 'intent-close', index: null, payload })).toEqual({ approved: true });
    expect(env.prompts[0].view.account).toEqual({ index: null, name: '', address: ACTIVE, type: 'unknown' });
    expect(kinds.checkMessage(message('wallet.intent_close', env.prompts[0].view)).valid).toBe(true);
  });

  test.each([
    ['Send again', 'intent-resend'],
    ['Raise the fee', 'intent-replace'],
    ['Close payment', 'intent-close'],
  ])('%s with the core\'s list refused: the sender labelled from main\'s own metadata', async (_label, kind) => {
    const env = setup({ wallets: rejected, localAccountByAddress: (address) => (address.toLowerCase() === ACTIVE.toLowerCase() ? MAIN_RECORD : null) });
    const [, payload] = PAYLOADS[kind];
    await env.approvals.confirm({ sender: chrome, kind, index: null, payload, feeChecked: false }, () => ({}));
    expect(env.prompts[0].view.account).toEqual(MAIN_RECORD);
  });

  // Codex on #1564: the real lookup over main's metadata. Two rows sharing
  // an index keep their own names; the main wallet's address comes from
  // `addresses.userWallet`; a record of another address asks nothing.
  const realLookup = (meta) => (address) => jest.requireActual('../identity-manager').findWalletRecordByAddress(address, meta);
  const BOB = '0x4444444444444444444444444444444444444444';

  test("two rows at one index: Bob's payment shows Bob, never Alice", async () => {
    const meta = {
      derivedWallets: [
        { index: 1, name: 'Alice', address: ACTIVE },
        { index: 1, name: 'Bob', address: BOB },
      ],
    };
    const env = setup({ wallets: rejected, localAccountByAddress: realLookup(meta) });
    const [, payload] = PAYLOADS['intent-resend'];
    await env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: { ...payload, sender: BOB } }, () => ({}));
    expect(env.prompts[0].view.account).toEqual({ index: 1, name: 'Bob', address: BOB, type: 'mnemonic' });
  });

  test("the main wallet's address kept in addresses.userWallet: Close payment names it", async () => {
    const meta = { addresses: { userWallet: ACTIVE }, derivedWallets: [{ index: 0, name: 'Main Wallet' }] };
    const env = setup({ wallets: rejected, localAccountByAddress: realLookup(meta) });
    const [, payload] = PAYLOADS['intent-close'];
    await env.approvals.confirm({ sender: chrome, kind: 'intent-close', index: null, payload });
    expect(env.prompts[0].view.account).toEqual({ index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' });
  });

  test('a malformed row after the matching one: the sender is still found', async () => {
    const meta = { derivedWallets: [{ index: 1, name: 'Alice', address: ACTIVE }, null] };
    const env = setup({ wallets: rejected, localAccountByAddress: realLookup(meta) });
    const [, payload] = PAYLOADS['intent-close'];
    await env.approvals.confirm({ sender: chrome, kind: 'intent-close', index: null, payload });
    expect(env.prompts[0].view.account).toEqual({ index: 1, name: 'Alice', address: ACTIVE, type: 'mnemonic' });
  });

  test('a local record of another address than the sender: nothing asked', async () => {
    const env = setup({ wallets: rejected, localAccountByAddress: () => ({ index: 1, name: 'Alice', address: BOB, type: 'mnemonic' }) });
    const [, payload] = PAYLOADS['intent-resend'];
    await expect(env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload }, () => ({}))).rejects.toThrow(
      "Freedom couldn't read the wallet's accounts right now"
    );
    expect(env.prompts).toEqual([]);
  });

  test.each([
    ['Send again', 'intent-resend'],
    ['Raise the fee', 'intent-replace'],
  ])("%s with the core's list refused and metadata main can't read: nothing asked", async (_label, kind) => {
    const env = setup({
      wallets: rejected,
      localAccountByAddress: () => {
        throw new Error('vault-meta.json is torn');
      },
    });
    const [, payload] = PAYLOADS[kind];
    const onApproved = jest.fn();
    await expect(env.approvals.confirm({ sender: chrome, kind, index: null, payload, feeChecked: false }, onApproved)).rejects.toThrow(
      "Freedom couldn't read the wallet's accounts right now"
    );
    expect(env.prompts).toEqual([]);
    expect(onApproved).not.toHaveBeenCalled();
  });
});

describe('main\'s views', () => {
  test('the account by index or by address, the chain\'s name and symbol, and a token transfer read from the data', async () => {
    const env = setup();
    const data = `0xa9059cbb${'0'.repeat(24)}${TO.slice(2)}${(5n * 10n ** 18n).toString(16).padStart(64, '0')}`;
    const view = await env.approvals.viewOf('wallet-send', 0, { ...SEND, value: '0', data }, { verdict: BELOW, askAgain: false });
    expect(view.account).toEqual({ index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' });
    expect(view.chain).toEqual({ id: 100, name: 'Gnosis Chain', symbol: 'xDAI' });
    expect(view.transfer).toEqual({ token: TO, recipient: TO.toLowerCase(), amount: '5000000000000000000' });
    expect(view.fee).toEqual({ gasLimit: '21000', maxFeePerGas: '1000000000', maxPriorityFeePerGas: '1000000' });
    const intent = await env.approvals.viewOf('intent-close', null, PAYLOADS['intent-close'][1], { verdict: null, askAgain: false });
    expect(intent.account.name).toBe('Main Wallet');
    const stranger = await env.approvals.viewOf('intent-resend', null, { ...PAYLOADS['intent-resend'][1], sender: SAFE.replace('3', '4') }, {});
    expect(stranger.account).toMatchObject({ index: null, type: 'unknown' });
    expect(kinds.checkMessage(message('wallet.intent_resend', stranger)).valid).toBe(true);
    expect(transferOf({ to: TO, data: '0xa9059cbb' })).toBeNull();
  });
});

describe("a step main runs in a window: a Safe owner's signature of the SafeTx the core built (safe/ledger-owners.js)", () => {
  test("asked in the window named, with no sender: the SafeTx's call and its nonce; recorded on the approval", async () => {
    const env = setup();
    const [index, payload] = PAYLOADS['safe-send'];
    const recorded = jest.fn(() => ({ recorded: true }));
    expect(await env.approvals.confirm({ windowId: 4, kind: 'safe-send', index, payload, feeChecked: false }, recorded)).toEqual({
      approved: true,
      recorded: true,
    });
    expect(env.prompts.map((prompt) => [prompt.windowId, prompt.kind])).toEqual([[4, 'wallet.safe_send']]);
    expect(env.prompts[0].view).toMatchObject({ tx: { to: TO, value: '0', data: '0x' }, safeTx: { nonce: 3 } });
    expect(recorded).toHaveBeenCalledTimes(1);
  });

  test('a window id wins over a sender; neither is no window', async () => {
    const env = setup();
    const [index, payload] = PAYLOADS['safe-send'];
    await env.approvals.confirm({ windowId: 4, sender: chrome, kind: 'safe-send', index, payload });
    expect(env.prompts.map((prompt) => prompt.windowId)).toEqual([4]);
    expect((await env.approvals.confirm({ kind: 'safe-send', index, payload })).code).toBe('NO_WINDOW');
  });
});

// The legacy routes are gone (r1 of #1399): no executor fee main mints a
// token for (the core's own is `confirmCoreFee`), and no Safe send but the
// SafeTx the core built.
describe('no legacy Safe route in confirm', () => {
  test("executor-send isn't a kind confirm asks: it throws, nothing asked, nothing minted", async () => {
    const env = setup();
    const minted = jest.fn(() => ({ token: 'executor-token' }));
    const payload = { chainId: 100, to: SAFE, value: '0', data: '0x6a761202', gasLimit: '90000', gasPrice: '2000000000' };
    await expect(
      env.approvals.confirm({ windowId: 4, kind: 'executor-send', index: 0, payload, feeChecked: true }, minted)
    ).rejects.toThrow('not a wallet kind');
    expect(PROMPT_KINDS['executor-send']).toBeUndefined();
    expect(env.prompts).toEqual([]);
    expect(minted).not.toHaveBeenCalled();
  });

  test("a Safe send without the core's SafeTx (the old call-only view) throws: nothing asked, nothing minted", async () => {
    const env = setup();
    const minted = jest.fn(() => ({ token: 'safe-token' }));
    for (const payload of [{ tx: { to: TO, value: '0', data: '0x' }, chainId: 100 }, { chainId: 100, safeTx: null }]) {
      await expect(env.approvals.confirm({ sender: chrome, kind: 'safe-send', index: 1000, payload }, minted)).rejects.toThrow(
        'only the SafeTx the core built'
      );
    }
    expect(env.prompts).toEqual([]);
    expect(minted).not.toHaveBeenCalled();
  });
});

// freedom-core design 0016, SAFE-3 (the plan's point 8): a Safe execution's
// executor fee the core's own check stopped (`safe.execute`'s `{ fee_check }`)
// is asked as `wallet.executor_send` in the board's window with the core's
// verdict, and the core's `fee_ack` runs on the approval: main runs no fee
// check and mints nothing.
describe("the core's executor fee (SAFE-3)", () => {
  const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const CORE_VERDICT = { ...BELOW, comparable: false, ratio: null, basis: null, autoApprove: false, askAgain: false };
  const request = (overrides = {}) => ({ windowId: 1, index: 0, safe: SAFE_ADDRESS, chainId: 100, verdict: CORE_VERDICT, ...overrides });

  test("the core's verdict, the Safe and its payer, fitting the template; the fee_ack on the approval", async () => {
    const env = setup();
    const ack = jest.fn(async ({ feeAcknowledged }) => ({ answer: { send: { feeAcknowledged } } }));
    expect(await env.approvals.confirmCoreFee(request(), ack)).toEqual({ approved: true, answer: { send: { feeAcknowledged: false } } });
    expect(env.prompts).toHaveLength(1);
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe('wallet.executor_send');
    expect(prompt.view).toEqual({
      account: { index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      tx: { to: SAFE_ADDRESS, value: '0', data: '0x' },
      fee: null,
      // The verdict's own fields: the core's at-approval flag isn't shown.
      feeCheck: { maxCost: BELOW.maxCost, comparable: false, ratio: null, above: false, oneEndpoint: false, basis: null, autoApprove: false },
      feeAskAgain: false,
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ feeAcknowledged: true })).toBeNull();
    // Main judges nothing of its own here.
    expect(env.checkAtApproval).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
  });

  test('above the threshold: asked again in the panel, and the second press acknowledges it', async () => {
    const env = setup();
    const ack = jest.fn(async () => ({ answer: 'sent' }));
    const above = { ...CORE_VERDICT, comparable: true, ratio: '4.5', above: true, basis: 'quote', askAgain: true };
    expect(await env.approvals.confirmCoreFee(request({ verdict: above }), ack)).toEqual({ approved: true, answer: 'sent' });
    expect(env.prompts.map((prompt) => [prompt.view.feeCheck.above, prompt.view.feeAskAgain])).toEqual([
      [true, false],
      [true, true],
    ]);
    expect(kinds.checkMessage(message('wallet.executor_send', env.prompts[1].view)).valid).toBe(true);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith({ feeAcknowledged: true });

    // Rejected at the second press: no fee_ack.
    const rejected = setup();
    rejected.decisions.push({ approve: true, choices: {} }, { approve: false, choices: {} });
    const none = jest.fn();
    expect(await rejected.approvals.confirmCoreFee(request({ verdict: above }), none)).toEqual(REJECTED);
    expect(none).not.toHaveBeenCalled();
  });

  test('a rejection, no window, no account or a full budget: no fee_ack; each prompt released', async () => {
    const ack = jest.fn();
    const rejected = setup();
    rejected.decisions.push({ approve: false, choices: {} });
    expect(await rejected.approvals.confirmCoreFee(request(), ack)).toEqual(REJECTED);
    const released = jest.fn();
    rejected.prompts[0].released.then(released);
    await new Promise((resolve) => setImmediate(resolve));
    expect(released).toHaveBeenCalled();

    const env = setup();
    // The board's window only: a chrome's word names none.
    expect((await env.approvals.confirmCoreFee(request({ windowId: undefined, sender: chrome }), ack)).code).toBe('NO_WINDOW');
    expect(await env.approvals.confirmCoreFee(request({ index: 7 }), ack)).toEqual(NO_ACCOUNT);
    expect(env.prompts).toHaveLength(0);
    // Each board's own window.
    await env.approvals.confirmCoreFee(request({ windowId: 4 }), async () => ({}));
    await env.approvals.confirmCoreFee(request({ windowId: 5 }), async () => ({}));
    expect(env.prompts.map((prompt) => prompt.windowId)).toEqual([4, 5]);

    const limited = setup();
    limited.decisions.push({ error: 'limit' });
    expect((await limited.approvals.confirmCoreFee(request(), ack)).code).toBe('LIMIT_EXCEEDED');
    expect(ack).not.toHaveBeenCalled();
  });

  test('a fee_ack that throws is released all the same, and the error reaches the caller', async () => {
    const env = setup();
    await expect(
      env.approvals.confirmCoreFee(request(), () => {
        throw Object.assign(new Error('Fund it'), { code: 'SAFE_NEEDS_FUNDS' });
      })
    ).rejects.toMatchObject({ code: 'SAFE_NEEDS_FUNDS' });
    const released = jest.fn();
    env.prompts[0].released.then(released);
    await new Promise((resolve) => setImmediate(resolve));
    expect(released).toHaveBeenCalled();
  });

  test('no verdict, or no Safe address, asks nothing', async () => {
    const env = setup();
    await expect(env.approvals.confirmCoreFee(request({ verdict: null }))).rejects.toThrow('no fee verdict');
    await expect(env.approvals.confirmCoreFee(request({ safe: 'Team' }))).rejects.toThrow('no Safe address');
    expect(env.prompts).toHaveLength(0);
  });
});

// APS-4: a held payment's resend asked again by the chrome, because the
// payment was replaced after the first approval, says so in the panel.
describe('a resend asked again after a replacement', () => {
  const RESEND = PAYLOADS['intent-resend'][1];
  const REPLACED = { ...RESEND, hash: `0x${'cd'.repeat(32)}` };
  const ask = (env, payload) =>
    env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload, feeChecked: false }, () => ({ token: 't' }));

  test('names the transaction approved before; a first ask, and the same transaction again, name none', async () => {
    const env = setup();
    await ask(env, RESEND);
    expect(env.prompts[0].view.replaced).toBeNull();
    await ask(env, REPLACED);
    expect(env.prompts[1].view.replaced).toBe(HASH);
    expect(kinds.checkMessage(message('wallet.intent_resend', env.prompts[1].view)).valid).toBe(true);
    // Read once: the next ask of the same transaction is a plain one.
    await ask(env, REPLACED);
    expect(env.prompts[2].view.replaced).toBeNull();
  });

  test('not after a rejection, not for another payment, and not once the approval\'s token has lapsed', async () => {
    let clock = 0;
    const env = setup({ now: () => clock });
    env.decisions.push({ approve: false });
    await ask(env, RESEND);
    await ask(env, REPLACED);
    expect(env.prompts[1].view.replaced).toBeNull();
    await ask(env, RESEND);
    await ask(env, { ...REPLACED, intentId: 'intent-456' });
    expect(env.prompts[3].view.replaced).toBeNull();
    await ask(env, RESEND);
    clock += 2 * 60 * 1000 + 1;
    await ask(env, REPLACED);
    expect(env.prompts[5].view.replaced).toBeNull();
  });
});

// freedom-core design 0011, APS-5: x402's payment asks in the window's panel,
// with main's view, so that the chrome mints no approval at all.
describe('x402\'s payment asks in the window\'s panel', () => {
  const PAYMENT = {
    webContentsId: 42,
    detectionId: 'req-9100',
    url: 'https://pay.example/article?id=7',
    acceptIndex: 1,
    accept: { scheme: 'exact', network: 'eip155:8453', amount: '2500000', asset: USDC, payTo: TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } },
    grant: null,
  };
  test('a payment: main\'s view of the active account, the seller\'s entry and the grant, fitting its template', async () => {
    const env = setup();
    const minted = await env.approvals.confirm({ sender: chrome, kind: 'x402-payment', index: 0, payload: PAYMENT, feeChecked: false }, () => ({ token: 't' }));
    expect(minted).toEqual({ token: 't', approved: true });
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe('wallet.x402_payment');
    expect(prompt.view).toEqual({
      account: WALLETS[0],
      site: 'https://pay.example',
      url: PAYMENT.url,
      payment: { scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '2500000', payTo: TO },
      chain: { id: 8453, name: 'Base', symbol: 'ETH' },
      token: { symbol: 'USDC', decimals: 6 },
      grant: null,
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ grant: { capAmount: '1' } })).toBeNull();

    // With an allowance, on a phone account; a V1 entry main reads no chain for.
    await env.approvals.confirm({
      sender: chrome,
      kind: 'x402-payment',
      index: 1,
      payload: { ...PAYMENT, accept: { scheme: 'exact', network: 'base', maxAmountRequired: '7', asset: USDC, payTo: TO }, grant: { capAmount: '9000000', windowSeconds: 86400 } },
    });
    const v1 = env.prompts[1].view;
    expect(v1).toMatchObject({ account: { index: 1, type: 'ledger' }, chain: null, token: null, grant: { capAmount: '9000000', windowSeconds: 86400 } });
    expect(v1.payment.amount).toBe('7');
    expect(kinds.checkMessage(message('wallet.x402_payment', v1)).valid).toBe(true);
  });

  test('a payment: a rejection says no, and an account main can\'t show asks nothing', async () => {
    const env = setup();
    env.decisions.push({ approve: false, choices: {} });
    const onApproved = jest.fn(() => ({ token: 't' }));
    expect(await env.approvals.confirm({ sender: chrome, kind: 'x402-payment', index: 0, payload: PAYMENT }, onApproved)).toEqual(REJECTED);
    expect(await env.approvals.confirm({ sender: chrome, kind: 'x402-payment', index: 77, payload: PAYMENT }, onApproved)).toEqual(NO_ACCOUNT);
    expect(env.prompts).toHaveLength(1);
    expect(onApproved).not.toHaveBeenCalled();
  });
});

// A sign-in to a site over HTTP (#1152): the card picks the account and
// shows the message; the window's panel approves main's own message.
describe('a sign-in asks in the window\'s panel', () => {
  const MESSAGE = `club.example wants you to sign in with your Ethereum account:\n${ACTIVE}\n\n\nURI: https://club.example/\nVersion: 1\nChain ID: 1\nNonce: 8nQ2vLx0mK91\nIssued At: 2026-12-11T18:00:00.000Z`;
  const REQUEST = { message: MESSAGE, site: 'club.example', webContentsId: 7 };

  test("main's view of the account and its message, fitting its template", async () => {
    const env = setup();
    const minted = await env.approvals.confirm({ sender: chrome, kind: 'sign-in', index: 0, payload: REQUEST, feeChecked: false }, () => ({ token: 't' }));
    expect(minted).toEqual({ token: 't', approved: true });
    const [prompt] = env.prompts;
    expect(prompt.kind).toBe('wallet.sign_in');
    expect(prompt.view).toEqual({ account: WALLETS[0], site: 'club.example', message: MESSAGE });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(PROMPT_KINDS['sign-in']).toBe('wallet.sign_in');
  });

  test('a rejection says no, and an account main can\'t show asks nothing', async () => {
    const env = setup();
    env.decisions.push({ approve: false, choices: {} });
    const onApproved = jest.fn(() => ({ token: 't' }));
    expect(await env.approvals.confirm({ sender: chrome, kind: 'sign-in', index: 0, payload: REQUEST }, onApproved)).toEqual(REJECTED);
    expect(await env.approvals.confirm({ sender: chrome, kind: 'sign-in', index: 77, payload: REQUEST }, onApproved)).toEqual(NO_ACCOUNT);
    expect(env.prompts).toHaveLength(1);
    expect(onApproved).not.toHaveBeenCalled();
  });
});

// freedom-core design 0016, SAFE-3: a Safe's activation, or its speed-up, is
// asked in the asking chrome's window every time (`wallet.safe_activate`):
// the fee the core's check passed on its own, or its verdict, asked again
// above the threshold.
describe('a Safe activation (SAFE-3)', () => {
  const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const FEE = { gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' };
  const CORE_VERDICT = { ...BELOW, comparable: false, ratio: null, basis: null, autoApprove: false, askAgain: false };
  const request = (overrides = {}) => ({ sender: chrome, index: 0, safe: SAFE_ADDRESS, chainId: 100, fee: FEE, speedUp: false, ...overrides });

  test("the fee the core's check passed: shown, fitting the template, and onApproved on the approval", async () => {
    const env = setup();
    const approved = jest.fn(async () => ({ answer: 'deploy' }));
    expect(await env.approvals.confirmActivation(request(), approved)).toEqual({ approved: true, answer: 'deploy' });
    expect(env.prompts).toHaveLength(1);
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe('wallet.safe_activate');
    expect(prompt.view).toEqual({
      account: { index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      safe: SAFE_ADDRESS,
      fee: FEE,
      feeCheck: null,
      feeAskAgain: false,
      speedUp: false,
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ feeAcknowledged: true })).toBeNull();
    expect(env.checkAtApproval).not.toHaveBeenCalled();
    expect(approved).toHaveBeenCalledTimes(1);
  });

  test("the core's verdict above the threshold: asked again; a speed-up says so; a rejection runs nothing", async () => {
    const env = setup();
    const approved = jest.fn(async () => ({}));
    const above = { ...CORE_VERDICT, comparable: true, ratio: '4.5', above: true, basis: 'quote', askAgain: true };
    await env.approvals.confirmActivation(request({ fee: null, verdict: above, speedUp: true }), approved);
    expect(env.prompts.map((prompt) => [prompt.view.feeCheck.above, prompt.view.feeAskAgain, prompt.view.speedUp, prompt.view.fee])).toEqual([
      [true, false, true, null],
      [true, true, true, null],
    ]);
    expect(kinds.checkMessage(message('wallet.safe_activate', env.prompts[1].view)).valid).toBe(true);
    expect(approved).toHaveBeenCalledTimes(1);

    const rejected = setup();
    rejected.decisions.push({ approve: false, choices: {} });
    const none = jest.fn();
    expect(await rejected.approvals.confirmActivation(request(), none)).toEqual(REJECTED);
    expect(none).not.toHaveBeenCalled();
  });

  test('no window, no account, no fee to show, or not a Safe address: nothing asked', async () => {
    const env = setup();
    const none = jest.fn();
    expect((await env.approvals.confirmActivation(request({ sender: { id: 7 } }), none)).code).toBe('NO_WINDOW');
    expect(await env.approvals.confirmActivation(request({ index: 7 }), none)).toEqual(NO_ACCOUNT);
    await expect(env.approvals.confirmActivation(request({ fee: null }), none)).rejects.toThrow('no fee to show');
    await expect(env.approvals.confirmActivation(request({ fee: { gasLimit: '1' } }), none)).rejects.toThrow('no fee to show');
    await expect(env.approvals.confirmActivation(request({ safe: 'Team Safe' }), none)).rejects.toThrow('no Safe address');
    expect(env.prompts).toEqual([]);
    expect(none).not.toHaveBeenCalled();
  });
});

// Codex rounds 3 and 4 on #1563: an account's removal is asked in the
// asking chrome's window (`wallet.account_remove`), from main's record of
// it: what adds it back, by its kind, and what the journal still holds.
describe("an account's removal", () => {
  const NONE = { payments: 0, activation: false, executions: 0 };
  const safeRequest = (overrides = {}) => ({
    sender: chrome,
    index: 1000,
    account: { type: 'safe', address: SAFE, path: null },
    chainId: 100,
    safe: { address: SAFE, owners: [0, 1], threshold: 2 },
    held: NONE,
    ...overrides,
  });

  test("a Safe: shown from main's record, fitting the template; approved, it says so", async () => {
    const env = setup();
    expect(await env.approvals.confirmAccountRemoval(safeRequest({ held: { payments: 0, activation: true, executions: 2 } }))).toEqual({ approved: true });
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe('wallet.account_remove');
    expect(prompt.view).toEqual({
      account: { index: 1000, name: 'Team Safe', address: SAFE, type: 'safe' },
      recovery: 'safe',
      path: null,
      safe: {
        chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
        owners: [
          { index: 0, name: 'Main Wallet', address: ACTIVE, type: 'mnemonic' },
          { index: 1, name: 'Ledger', address: TO, type: 'ledger' },
        ],
        threshold: 2,
      },
      held: { payments: 0, activation: true, executions: 2 },
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ force: true })).toBeNull();
  });

  test.each([
    ['a phone account', { type: 'remote', address: TO, path: null }, 1, 'phone', null],
    ['a phrase account', { type: 'mnemonic', address: ACTIVE, path: null }, 0, 'phrase', null],
    ['one at its own path', { type: 'mnemonic', address: ACTIVE, path: "m/44'/60'/0'/0/9" }, 0, 'path', "m/44'/60'/0'/0/9"],
    ['a Ledger account', { type: 'ledger', address: TO, path: "44'/60'/0'/0/0" }, 1, 'ledger', null],
  ])('%s: what adds it back, and its held payments', async (_label, account, index, recovery, path) => {
    const env = setup();
    await env.approvals.confirmAccountRemoval({ sender: chrome, index, account, held: { payments: 3, activation: false, executions: 0 } });
    expect(env.prompts[0].view).toMatchObject({ recovery, path, safe: null, held: { payments: 3 } });
    expect(kinds.checkMessage(message('wallet.account_remove', env.prompts[0].view)).valid).toBe(true);
  });

  test("rejected: no; no window, or a record that isn't the listed account: nothing asked", async () => {
    const rejected = setup();
    rejected.decisions.push({ approve: false, choices: {} });
    expect(await rejected.approvals.confirmAccountRemoval(safeRequest())).toEqual(REJECTED);

    const env = setup();
    expect((await env.approvals.confirmAccountRemoval(safeRequest({ sender: { id: 7 } }))).code).toBe('NO_WINDOW');
    expect(await env.approvals.confirmAccountRemoval(safeRequest({ index: 7 }))).toEqual(NO_ACCOUNT);
    expect(await env.approvals.confirmAccountRemoval(safeRequest({ safe: { address: ACTIVE, owners: [0], threshold: 1 } }))).toEqual(NO_ACCOUNT);
    expect(await env.approvals.confirmAccountRemoval({ sender: chrome, index: 0, account: { type: 'mnemonic', address: TO }, held: NONE })).toEqual(NO_ACCOUNT);
    await expect(env.approvals.confirmAccountRemoval(safeRequest({ safe: { address: 'Team Safe' } }))).rejects.toThrow('no Safe address');
    expect(env.prompts).toEqual([]);
  });

  test('an owner main no longer lists shows as one not in this wallet', async () => {
    const env = setup();
    await env.approvals.confirmAccountRemoval(safeRequest({ safe: { address: SAFE, owners: [0, 9], threshold: 1 } }));
    expect(env.prompts[0].view.safe.owners[1]).toEqual({ index: null, name: '', address: null, type: 'unknown' });
    expect(kinds.checkMessage(message('wallet.account_remove', env.prompts[0].view)).valid).toBe(true);
  });
});

// Codex round 3 on #1563: a held payment's resend names, from the journal's
// entry for the very hash it binds, the Safe it activates or executes for
// and the most its signed transaction can cost.
describe("a held payment's resend view", () => {
  const SAFE_ADDRESS = '0x41ad4887971f90bb3fe4d83eca65177281283261';
  const HASH = `0x${'cd'.repeat(32)}`;
  const binding = { intentId: 'deploy-1', chainId: 100, sender: ACTIVE, nonce: 7, hash: HASH };
  const deployment = {
    intentId: 'deploy-1',
    hash: HASH,
    context: { key: `safe-deploy:100:${SAFE_ADDRESS}` },
    fields: { to: '0x' + '4e'.repeat(20), gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' },
  };

  test("a held activation: its Safe and its fee, fitting the template", async () => {
    const env = setup({ heldIntent: async (id) => (id === 'deploy-1' ? deployment : null) });
    await env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: binding }, () => ({}));
    const [prompt] = env.prompts;
    expect(prompt.view).toMatchObject({
      safe: SAFE_ADDRESS,
      fee: { gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' },
      nonce: 7,
      hash: HASH,
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
  });

  // Codex round 4 on #1563: a journal that can't answer, or a Safe's entry
  // without its Safe or fee, is no view: nothing is asked, nothing minted.
  test("a journal that can't answer, or a Safe's entry missing its Safe or fee: nothing asked", async () => {
    const onApproved = jest.fn(() => ({ token: 't' }));
    const failing = setup({ heldIntent: async () => { throw new Error('the journal is not ready'); } });
    await expect(failing.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: binding }, onApproved)).rejects.toMatchObject({
      code: 'INTENT_UNREADABLE',
    });
    const partial = setup({ heldIntent: async () => ({ ...deployment, fields: { ...deployment.fields, gasLimit: undefined, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined, gasPrice: undefined } }) });
    await expect(partial.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: binding }, onApproved)).rejects.toMatchObject({
      code: 'INTENT_UNREADABLE',
    });
    expect(failing.prompts).toEqual([]);
    expect(partial.prompts).toEqual([]);
    expect(onApproved).not.toHaveBeenCalled();
  });

  // Codex round 5 on #1563: asked only from a matching entry. Another
  // hash, or no entry, asks nothing; an ordinary payment shows its fee,
  // with no Safe.
  test('another hash than the entry holds, or no entry: nothing asked; an ordinary payment: its fee, no Safe', async () => {
    for (const held of [{ ...deployment, hash: `0x${'ef'.repeat(32)}` }, null]) {
      const env = setup({ heldIntent: async () => held });
      const onApproved = jest.fn();
      await expect(env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: binding }, onApproved)).rejects.toMatchObject({
        code: 'INTENT_UNREADABLE',
      });
      expect(env.prompts).toEqual([]);
      expect(onApproved).not.toHaveBeenCalled();
    }
    const env = setup({ heldIntent: async () => ({ ...deployment, context: { key: 'wallet-send:1' } }) });
    await env.approvals.confirm({ sender: chrome, kind: 'intent-resend', index: null, payload: binding }, () => ({}));
    expect(env.prompts[0].view).toMatchObject({ safe: null, fee: expect.objectContaining({ gasLimit: '300000' }) });
  });
});

describe("Swarm storage the node's wallet pays for (publish-setup-service.js)", () => {
  const NODE_WALLET = '0x4444444444444444444444444444444444444444';
  const BATCH = 'ab'.repeat(32);
  const request = (overrides = {}) => ({
    sender: chrome,
    action: 'buy',
    wallet: NODE_WALLET,
    chainId: 100,
    cost: '420000000000000000',
    reserve: '15000000000000000',
    price: '2500000000000000',
    size: 688_000_000,
    days: 30,
    immutable: true,
    ...overrides,
  });

  test("main's record, fitting the template, in the window that chose it; approved only on the approval", async () => {
    const env = setup();
    const controller = new AbortController();
    expect(await env.approvals.confirmStorage({ ...request(), signal: controller.signal })).toEqual({ approved: true });
    expect(env.prompts).toHaveLength(1);
    const [prompt] = env.prompts;
    expect(prompt.windowId).toBe(1);
    expect(prompt.kind).toBe('wallet.swarm_storage');
    expect(prompt.signal).toBe(controller.signal);
    expect(prompt.view).toEqual({
      action: 'buy',
      wallet: NODE_WALLET,
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      cost: '420000000000000000',
      reserve: '15000000000000000',
      fundsReceived: false,
      price: '2500000000000000',
      size: 688_000_000,
      days: 30,
      immutable: true,
      batch: null,
      deposit: null,
      open: null,
      unresolved: false,
      noRoomListed: false,
      roomUnconfirmed: false,
      roomAt: null,
      besideOpen: null,
    });
    expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    expect(prompt.choices({})).toEqual({});
    expect(prompt.choices({ alwaysAllow: true })).toBeNull();

    // An extension and a deposit fit the template too.
    await env.approvals.confirmStorage(request({ action: 'extend', batch: BATCH, size: null, days: 90, immutable: null }));
    await env.approvals.confirmStorage(
      request({ action: 'deposit', price: null, size: null, days: null, immutable: null, deposit: '5000000000000000', reserve: '15000000000000000', fundsReceived: true })
    );
    for (const prompt of env.prompts.slice(1)) {
      expect(kinds.checkMessage(message(prompt.kind, prompt.view)).valid).toBe(true);
    }
    expect(env.prompts[2].view).toMatchObject({ action: 'deposit', deposit: '5000000000000000', reserve: '15000000000000000', fundsReceived: true });
    // Funds received is a yes or no, nothing else.
    await expect(env.approvals.confirmStorage(request({ fundsReceived: 'yes' }))).rejects.toThrow(/fundsReceived is malformed/);

    // Beside open payments (#1571): listed.
    // The bridge's word that it was sent reaches the card, and only that (round 22).
    const open = [
      { kind: 'deposit', amount: '1000000000000000', at: 1797000000000, hash: '0x1111111111111111111111111111111111111111111111111111111111111111', sent: true },
      { kind: 'swap', amount: '432000000000000000', at: 1797000000001, hash: null, sent: false },
    ];
    await env.approvals.confirmStorage(
      request({ action: 'deposit', price: null, size: null, days: null, immutable: null, deposit: '1000000000000000', open })
    );
    expect(env.prompts[3].view.open).toEqual(open);
    // All of them, past eight (round 10): 65, the newest included, and an external ceiling marked.
    const many = Array.from({ length: 65 }, (_, i) => ({ kind: 'deposit', amount: String(i + 1), at: 1797000000000 + i, hash: null, sent: false }));
    await env.approvals.confirmStorage(request({ action: 'deposit', price: null, size: null, days: null, immutable: null, deposit: '1000000000000000', open: many }));
    expect(env.prompts.at(-1).view.open).toEqual(many);
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    expect(kinds.checkMessage(message(env.prompts[3].kind, env.prompts[3].view)).valid).toBe(true);

    // A buy beside an earlier one that may have paid (round 30): said on
    // the card; only a buy carries it, and only as a boolean.
    await env.approvals.confirmStorage(request({ unresolved: true }));
    expect(env.prompts.at(-1).view).toMatchObject({ action: 'buy', unresolved: true });
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    await env.approvals.confirmStorage(request({ action: 'extend', batch: BATCH, size: null, days: 90, immutable: null, unresolved: true }));
    expect(env.prompts.at(-1).view.unresolved).toBe(false);
    await expect(env.approvals.confirmStorage(request({ unresolved: 'yes' }))).rejects.toThrow("a storage purchase's unresolved is malformed");
    // No batch listed with room (round 31): a buy or an extension carries
    // it, a top-up never, and only as a boolean.
    await env.approvals.confirmStorage(request({ noRoomListed: true }));
    expect(env.prompts.at(-1).view).toMatchObject({ action: 'buy', noRoomListed: true });
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    await env.approvals.confirmStorage(request({ action: 'deposit', price: null, size: null, days: null, immutable: null, deposit: '1000000000000000', noRoomListed: true }));
    expect(env.prompts.at(-1).view.noRoomListed).toBe(false);
    await expect(env.approvals.confirmStorage(request({ noRoomListed: 1 }))).rejects.toThrow("a storage purchase's noRoomListed is malformed");
    // Room not established (round 32): carried the same way.
    await env.approvals.confirmStorage(request({ roomUnconfirmed: true }));
    expect(env.prompts.at(-1).view).toMatchObject({ noRoomListed: false, roomUnconfirmed: true });
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    await expect(env.approvals.confirmStorage(request({ roomUnconfirmed: 'no' }))).rejects.toThrow("a storage purchase's roomUnconfirmed is malformed");
    // When that list was read (round 35): carried for the dated fact, never
    // on a top-up, and only as a time.
    await env.approvals.confirmStorage(request({ noRoomListed: true, roomAt: 1797000000000 }));
    expect(env.prompts.at(-1).view).toMatchObject({ noRoomListed: true, roomAt: 1797000000000 });
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    await env.approvals.confirmStorage(request({ action: 'deposit', price: null, size: null, days: null, immutable: null, deposit: '1000000000000000', roomAt: 1797000000000 }));
    expect(env.prompts.at(-1).view.roomAt).toBeNull();
    await expect(env.approvals.confirmStorage(request({ roomAt: 'now' }))).rejects.toThrow("a storage purchase's roomAt is malformed");
    // Top-ups open beside a buy's deposit (round 32): a buy carries them.
    const beside = [{ kind: 'deposit', amount: '1000000000000000', at: 1797000000000, hash: null, sent: true }];
    await env.approvals.confirmStorage(request({ besideOpen: beside }));
    expect(env.prompts.at(-1).view.besideOpen).toEqual(beside);
    expect(kinds.checkMessage(message(env.prompts.at(-1).kind, env.prompts.at(-1).view)).valid).toBe(true);
    await expect(env.approvals.confirmStorage(request({ besideOpen: [{ kind: 'nope' }] }))).rejects.toThrow("a storage purchase's besideOpen is malformed");
  });

  test('rejected, withdrawn or its window closed: REJECTED; the budget full: LIMITED; no window: nothing asked', async () => {
    const env = setup();
    env.decisions.push({ approve: false, choices: {} }, { closed: 'cancelled' }, { closed: 'closed' }, { error: { code: -32005 } });
    expect(await env.approvals.confirmStorage(request())).toEqual(REJECTED);
    expect(await env.approvals.confirmStorage(request())).toEqual(REJECTED);
    expect(await env.approvals.confirmStorage(request())).toEqual(REJECTED);
    expect((await env.approvals.confirmStorage(request())).code).toBe('LIMIT_EXCEEDED');
    const asked = env.prompts.length;
    expect((await env.approvals.confirmStorage(request({ sender: { id: 7 } }))).code).toBe('NO_WINDOW');
    expect(env.prompts).toHaveLength(asked);
  });

  test('a malformed record is a bug in main: thrown, nothing asked', async () => {
    const env = setup();
    await expect(env.approvals.confirmStorage(request({ action: 'swap' }))).rejects.toThrow('not a storage action');
    await expect(env.approvals.confirmStorage(request({ wallet: 'node' }))).rejects.toThrow('no node wallet');
    await expect(env.approvals.confirmStorage(request({ chainId: 0 }))).rejects.toThrow('no chain');
    await expect(env.approvals.confirmStorage(request({ cost: '-1' }))).rejects.toThrow('no cost');
    await expect(env.approvals.confirmStorage(request({ size: 1.5 }))).rejects.toThrow("size is malformed");
    await expect(env.approvals.confirmStorage(request({ batch: 'not-a-batch' }))).rejects.toThrow("batch is malformed");
    await expect(env.approvals.confirmStorage(request({ deposit: 'lots' }))).rejects.toThrow("deposit is malformed");
    await expect(env.approvals.confirmStorage(request({ price: '0.25' }))).rejects.toThrow('price is malformed');
    await expect(env.approvals.confirmStorage(request({ open: [{ kind: 'refill', amount: null, at: 1, hash: null }] }))).rejects.toThrow('open is malformed');
    await expect(env.approvals.confirmStorage(request({ open: [{ kind: 'deposit', amount: 'lots', at: 1, hash: null }] }))).rejects.toThrow('open is malformed');
    expect(env.prompts).toEqual([]);
  });
});

describe('a credit permission\'s prompt (#1571)', () => {
  test('a signal given withdraws it: the prompt, as the panel does, answers once it is aborted, and that is no approval', async () => {
    const env = setup();
    const controller = new AbortController();
    // The panel's prompt: answers when the user does, or when withdrawn.
    env.decisions.push((spec) => new Promise((resolve) => spec.signal.addEventListener('abort', () => resolve({ approve: false }), { once: true })));
    const asking = env.approvals.confirmCredit({ sender: chrome, signal: controller.signal, action: 'pay-peers' });
    await Promise.resolve();
    expect(env.prompts[0]).toMatchObject({ kind: 'wallet.swarm_credit', signal: controller.signal });
    controller.abort();
    expect((await asking).approved).not.toBe(true);
    // Without a signal, none is passed.
    expect(await env.approvals.confirmCredit({ sender: chrome, action: 'refill-cap', capPlur: '10000000000000', windowSeconds: 604800 })).toEqual({ approved: true });
    expect(env.prompts[1]).not.toHaveProperty('signal');
  });
});

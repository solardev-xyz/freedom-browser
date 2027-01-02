// The wallet's token snapshot (token-registry.js, freedom-core #784): every
// token a send names is current, but where a test says otherwise
// (`mockAssets.current`). The check's own cases: wallet-ipc.test.js.
const mockAssets = { current: () => true };
jest.mock('../token-registry', () => ({
  ...jest.requireActual('../token-registry'),
  assetCurrent: (...args) => mockAssets.current(...args),
}));

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn() },
  webContents: { fromId: jest.fn(() => null) },
  BrowserWindow: { fromWebContents: jest.fn(() => null) },
}));

jest.mock('qrcode', () => ({}));
jest.mock('./balance-service', () => ({ getBalancesWithCache: jest.fn(async () => ({ balances: null, fromCache: false })) }));
jest.mock('./chains', () => ({}));
jest.mock('./provider-manager', () => ({}));
jest.mock('./transaction-service', () => ({
  namesOwnFees: ({ maxFeePerGas, maxPriorityFeePerGas, gasPrice }) =>
    Boolean((maxFeePerGas && maxPriorityFeePerGas) || gasPrice),
}));
jest.mock('./tx-recorder', () => ({
  signAndRecord: jest.fn(),
  KINDS: { WALLET_SEND: 'wallet-send', DAPP_SEND: 'dapp-send' },
}));
// The wallet's accounts: the main vault account 0; Safe 7, whose address a
// safe-send token binds; Ledger 11, whose send's device step the send
// screen can cancel; and a phone (1000001), which picks its own fee.
const mockRecords = {
  0: { index: 0, name: 'Main', address: '0x' + 'aa'.repeat(20), type: 'mnemonic' },
  7: { index: 7, type: 'safe', address: '0x' + '77'.repeat(20) },
  11: { index: 11, type: 'ledger', address: '0x' + '11'.repeat(20), path: "44'/60'/0'/0/0" },
  1000001: { index: 1000001, name: 'My phone', type: 'remote', address: '0x' + '44'.repeat(20) },
};
jest.mock('../identity-manager', () => ({
  getActiveWalletIndex: jest.fn(() => 0),
  getWalletRecord: (index) => mockRecords[index] ?? null,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// Which account signs is the identity core's answer (`accounts.resolve`,
// freedom-browser #1566, option B), faked over these records
// (test/helpers/accounts-resolve-core.js), or over a file a test gives the
// core instead (`meta`), or failing as a test says (`fail`). `asked`: each
// question, in order.
const mockAccounts = { meta: undefined, fail: null, asked: [] };
jest.mock('./account-resolve', () => {
  const core = require('../../../test/helpers/accounts-resolve-core');
  const actual = jest.requireActual('./account-resolve');
  return {
    ...actual,
    ...actual.createAccountResolve((query, caller) => {
      mockAccounts.asked.push(query);
      // The core's active account is the suite's, unless a test gives a file.
      const active = jest.requireMock('../identity-manager').getActiveWalletIndex();
      const meta = mockAccounts.meta !== undefined ? mockAccounts.meta : core.metaOf(Object.values(mockRecords), { activeWalletIndex: active });
      return core.fakeAccountsCore(() => meta, { fail: mockAccounts.fail, unlocked: mockAccounts.unlocked === true })(query, caller);
    }),
  };
});
jest.mock('./rpc-manager', () => ({ retiredApiKeys: () => [] }));
// No stored key; a redactor that can't list them fails closed (rpc-errors.js).
jest.mock('../networks/network-registry', () => ({
  withoutApiKeys: (text) => String(text),
  // Freedom sends on every chain but one a test names (freedom-browser #1665).
  chainSendable: (chainId) => !globalThis.__unsendableChains?.has(Number(chainId)),
  CHAIN_NOT_SENDABLE: "Freedom can't send on this chain: it supports only chains whose currency has 18 decimals. Nothing was sent.",
}));
jest.mock('./signers', () => ({ getSigner: jest.fn() }));
jest.mock('./dapp-permissions', () => ({
  getPermission: jest.fn(() => null),
  getSigningAutoApprove: jest.fn(() => false),
}));
// A Safe's steps, the core's (safe/core-sends.js); what they do is
// core-sends.test.js's.
jest.mock('./safe/safe-transactions', () => ({
  confirmSafeSend: jest.fn(async () => ({ approved: true, token: 'safe-send-token', expiresAt: 1 })),
  proposeSafeSend: jest.fn(async () => ({ safeTxHash: '0xsafetx' })),
  signSafePending: jest.fn(async () => ({ collected: 2 })),
  getSafeSendState: jest.fn(() => null),
}));
jest.mock('../ens-resolver', () => ({ resolveEnsContent: jest.fn() }));
jest.mock('./safe/core-accounts', () => ({ activateSafe: jest.fn(), DEPLOY_CHAIN_ID: 100 }));
// The fee check at confirmation (design 0005, A): every send's fee passes,
// unless a test says otherwise.
jest.mock('./fee-check', () => {
  const actual = jest.requireActual('./fee-check');
  const passing = { comparable: true, ratio: '1', above: false, autoApprove: true, askAgain: false };
  return {
    ...actual,
    checkFees: jest.fn(async () => passing),
    checkAtApproval: jest.fn(async () => passing),
  };
});
// The approvals document (freedom-core design 0011, APS-3): it approves each
// prompt at once, minting on the approval as wallet-approvals.js does, unless
// a test gives its own panel.
const mockApprovingPanel = () => ({
  confirm: jest.fn(async (request, onApproved) => ({ ...(await onApproved({ feeAcknowledged: false })), approved: true })),
});
let mockWalletApprovals = mockApprovingPanel();
jest.mock('../approvals/wallet-approvals', () => {
  const actual = jest.requireActual('../approvals/wallet-approvals');
  return { ...actual, getWalletApprovals: () => mockWalletApprovals };
});
// The identity core's typed_data.hash (freedom-core design 0002, #88),
// simulated with ethers: the digest and the view, with its reports.
// Its approval tokens (design 0012, APB-1), simulated too.
const mockApprovals = require('../../../test/helpers/simulated-approvals').simulatedApprovals();
jest.mock('../core/vault-backend', () => {
  const { TypedDataEncoder } = require('ethers');
  const { simulatedView } = require('../../../test/helpers/simulated-vault-core');
  return {
    vaultBackend: {
      approval: mockApprovals.approval,
      typedDataView: jest.fn(async (data, options) => ({
        hash: TypedDataEncoder.hash(data.domain, data.types, data.message),
        view: simulatedView(data, options),
      })),
    },
  };
});
// x402's payment as main's record of its detection holds it (APS-5),
// replaced per test: the panel's prompt and its token bind this, not the
// chrome's copy.
// Main's record of the payment: what the chrome sent, unless a test says.
const mockX402Record = { build: (_sender, payload) => payload, assetCheck: () => {} };
jest.mock('../x402/ipc', () => ({
  paymentApprovalRequest: (sender, payload) => mockX402Record.build(sender, payload),
  // With main's check of the card's token against its entry, to run again
  // before the prompt and the mint (freedom-core #784).
  paymentApproval: (sender, payload, options) => ({
    request: mockX402Record.build(sender, payload),
    assetCheck: () => mockX402Record.assetCheck(options),
  }),
  CAP_EDIT_REFUSED: "An auto-pay cap can only be lowered here: to raise one, set a new cap when you approve a payment",
}));
jest.mock('./auto-approve-pause', () => ({
  transactionAutoApprovePaused: jest.fn(async () => false),
  takeSiteTurn: jest.fn(async () => () => {}),
  sitePaymentWaiting: jest.fn(async () => false),
}));

const { buildTxRecordContext, registerWalletIpc } = require('./wallet-ipc');
const { ipcMain, webContents } = require('electron');
const { getBalancesWithCache } = require('./balance-service');

describe('wallet-ipc', () => {
  test('renderer context cannot override fixed payment-history kind', () => {
    expect(buildTxRecordContext('dapp-send', {
      kind: 'wallet-send',
      origin: 'https://app.example',
    })).toEqual({
      kind: 'dapp-send',
      origin: 'https://app.example',
    });
  });
});


// freedom-core #784: the chains and a fresh balance read need the identity
// core's built-in list (networks/core-builtins.js); without it they refuse.
test('the chain channels and a fresh balance read refuse without the core’s built-in list', async () => {
  registerWalletIpc();
  const handlerOf = (name) => ipcMain.handle.mock.calls.find(([channel]) => channel === name)[1];
  const refused = { success: false, error: "Freedom couldn't read its built-in chains and tokens from the identity core" };
  expect(await handlerOf('wallet:get-chain')({}, 100)).toEqual(refused);
  expect(await handlerOf('wallet:get-chains')({})).toEqual(refused);
  expect(await handlerOf('wallet:get-balances')({}, '0xabc')).toEqual(refused);
});

test('startup cached balance IPC never starts a fresh read', async () => {
  registerWalletIpc();
  const handler = ipcMain.handle.mock.calls.find(([channel]) => channel === 'wallet:get-balances-cached')[1];
  await handler({}, '0xabc');
  expect(getBalancesWithCache).toHaveBeenCalledWith('0xabc', false);
});

test("a wallet handler runs for its chrome's window: a phone account's job shows there (APS-4)", async () => {
  const { BrowserWindow } = require('electron');
  const { requestWindowId } = require('../windows/request-window');
  const chrome = { id: 41 };
  BrowserWindow.fromWebContents.mockImplementation((contents) =>
    contents === chrome ? { id: 6, webContents: chrome, isDestroyed: () => false } : null
  );
  registerWalletIpc();
  const handler = ipcMain.handle.mock.calls.find(([channel]) => channel === 'wallet:get-balances-cached')[1];
  getBalancesWithCache.mockImplementationOnce(async () => ({ balances: requestWindowId(), fromCache: true }));
  expect(await handler({ sender: chrome }, '0xabc')).toEqual(expect.objectContaining({ balances: 6 }));
  // Not a chrome window's own webContents: no window.
  getBalancesWithCache.mockImplementationOnce(async () => ({ balances: requestWindowId(), fromCache: true }));
  expect(await handler({ sender: { id: 42 } }, '0xabc')).toEqual(expect.objectContaining({ balances: null }));
  BrowserWindow.fromWebContents.mockReset().mockReturnValue(null);
});

// Security audit O-7: every signing handler refuses unless it is handed a
// confirmation token main issued for exactly this request. A site's rules
// are main's to read, for a page's request it holds (freedom-core design
// 0011): no handler here honours one.
describe('signing handlers require a main-side confirmation', () => {
  const { signAndRecord } = require('./tx-recorder');
  const { getSigner } = require('./signers');
  const { getActiveWalletIndex } = require('../identity-manager');
  const dappPermissions = require('./dapp-permissions');
  const { proposeSafeSend } = require('./safe/safe-transactions');
  const confirmations = require('./signing-confirmation');
  const { toCoreTransaction, buildTransaction } = require('./signing-utils');
  // Tokens outstanding: the core's.
  const outstanding = () => mockApprovals.outstanding();
  // What the core signed: a token is checked as it signs (design 0012).
  let signedTxs = [];

  const SITE = 'https://app.example';
  // The chrome window that sends every wallet IPC, and its tab guests by
  // webContents id (#764: an auto-approve claim is checked against the
  // requesting guest's own page).
  const CHROME = { id: 1 };
  const AUTO = { sender: CHROME };
  let guests;
  const guest = (id, url, { host = CHROME, destroyed = false } = {}) => {
    guests.set(id, {
      id,
      hostWebContents: host,
      getURL: () => url,
      isDestroyed: () => destroyed,
    });
  };
  const TX = {
    to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    value: '0',
    data: '0x095ea7b3' + '00'.repeat(64),
    gasLimit: '50000',
    gasPrice: '1000000000',
    chainId: 100,
  };
  let handlers;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    confirmations._reset();
    mockApprovals.reset();
    mockWalletApprovals = mockApprovingPanel();
    signedTxs = [];
    ipcMain.handle.mockClear();
    registerWalletIpc();
    handlers = Object.fromEntries(ipcMain.handle.mock.calls.map(([channel, fn]) => [channel, fn]));
    mockAccounts.meta = undefined;
    mockAccounts.fail = null;
    mockAccounts.asked = [];
    mockAccounts.unlocked = false;
    // The account's signer presents its confirmation to the (simulated)
    // core as it signs, which spends it there (design 0012, APB-1).
    getSigner.mockReset().mockImplementation(async (index, authorized = {}) => ({
      signTransaction: async (tx) => {
        try {
          mockApprovals.authorize(
            'sign.transaction',
            index,
            { tx: toCoreTransaction(tx).tx },
            authorized.confirmation ? confirmations.signingAuthorization(authorized.confirmation) : {}
          );
        } catch (err) {
          throw confirmations.confirmationError(err);
        }
        signedTxs.push(tx);
      },
    }));
    signAndRecord.mockReset().mockImplementation(async (tx, signer) => {
      // A phone signs and sends in one step.
      if (signer.sendTransaction) await signer.sendTransaction(tx);
      else await signer.signTransaction(buildTransaction({ ...tx, nonce: 0 }));
      return { hash: '0xhash' };
    });
    getActiveWalletIndex.mockReset().mockReturnValue(0);
    dappPermissions.getPermission.mockReset().mockReturnValue(null);
    dappPermissions.getSigningAutoApprove.mockReset().mockReturnValue(false);
    proposeSafeSend.mockClear();
    guests = new Map();
    webContents.fromId.mockReset().mockImplementation((id) => guests.get(id) ?? null);
    // The requesting page (guest 12) is on SITE unless a test says otherwise.
    guest(12, `${SITE}/swap#/route`);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function mint(kind, index, payload) {
    const result = await handlers['wallet:confirm-signing']({}, kind, index, payload);
    expect(result.success).toBe(true);
    return result.token;
  }

  describe('wallet:send-transaction', () => {
    test('without a token: refused, nothing signed', async () => {
      const result = await handlers['wallet:send-transaction']({}, TX, {});
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(signAndRecord).not.toHaveBeenCalled();
    });

    test('with a token for this transaction: signed once', async () => {
      const confirmation = await mint('wallet-send', null, TX);
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation });
      expect(result).toMatchObject({ success: true, hash: '0xhash' });
      expect(signedTxs).toHaveLength(1);

      const replay = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation });
      expect(replay).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      // Refused by the core as it was presented: nothing signed.
      expect(signedTxs).toHaveLength(1);
    });

    test("an executor-send token is refused before any signature, and burnt", async () => {
      // The core reads a transaction token's kind from the token: main checks
      // the route's against the kind it minted, as its JS check did. (The
      // chrome gets no executor-send token: minted here as main.)
      const { token: confirmation } = await confirmations.issueConfirmation('executor-send', 0, TX);
      mockApprovals.calls.length = 0;
      getSigner.mockClear();
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(result.error).toMatch(/request differs from what was confirmed/);
      expect(signAndRecord).not.toHaveBeenCalled();
      expect(getSigner).not.toHaveBeenCalled();
      expect(signedTxs).toEqual([]);
      // Nothing asked of the core but the burn.
      expect(mockApprovals.calls.map((call) => call.method)).toEqual(['approval.discard']);
      expect(mockApprovals.calls[0].params).toEqual({ token: confirmation });
      expect(outstanding()).toBe(0);
      // Burnt: the executor's own route can't present it either.
      const { confirmationFor } = confirmations;
      expect(() => confirmationFor(confirmation, 'executor-send', 0, TX)).toThrow(/unknown or already used/);
    });

    test('a changed recipient is refused', async () => {
      const confirmation = await mint('wallet-send', null, TX);
      const result = await handlers['wallet:send-transaction'](
        {}, { ...TX, to: '0x' + '66'.repeat(20) }, {}, { confirmation });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(signedTxs).toEqual([]);
    });

    test('the account active when confirming is the one bound', async () => {
      const confirmation = await mint('wallet-send', 5 /* ignored */, TX);
      getActiveWalletIndex.mockReturnValue(1);
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(signedTxs).toEqual([]);
    });

    test("main says with the token whether the send's account is a Ledger's, whose device step can be cancelled", async () => {
      // The renderer's index is ignored: main's active account decides.
      getActiveWalletIndex.mockReturnValue(11);
      const ledger = await handlers['wallet:confirm-signing']({}, 'wallet-send', 0, TX);
      expect(ledger).toMatchObject({ success: true, cancellable: true });
      getActiveWalletIndex.mockReturnValue(0);
      const software = await handlers['wallet:confirm-signing']({}, 'wallet-send', 11, TX);
      expect(software.success).toBe(true);
      expect(software).not.toHaveProperty('cancellable');
    });

    // freedom-browser #1665 (Codex on #1667, A1): nothing is asked for a
    // send on a custom chain saved with currency decimals other than 18: the
    // wallet's own, a Safe's, a held payment's again or its replacement.
    test('a send on a chain Freedom sends nothing on is refused before anything is asked', async () => {
      globalThis.__unsendableChains = new Set([777]);
      try {
        const refused = {
          success: false,
          error: "Freedom can't send on this chain: it supports only chains whose currency has 18 decimals. Nothing was sent.",
          code: 'SIGNING_NOT_CONFIRMED',
        };
        const confirm = jest.spyOn(mockWalletApprovals, 'confirm');
        for (const [kind, payload] of [
          ['wallet-send', { ...TX, chainId: 777 }],
          ['safe-send', { tx: { to: TX.to, value: '0', data: '0x' }, chainId: 777 }],
          ['intent-resend', { intentId: 'x', chainId: 777 }],
          ['intent-replace', { intentId: 'x', ...TX, chainId: 777 }],
        ]) {
          expect(await handlers['wallet:confirm-signing']({}, kind, 0, payload)).toEqual(refused);
        }
        expect(confirm).not.toHaveBeenCalled();
        expect(mockAccounts.asked).toEqual([]);
        // Another chain: asked, as before.
        expect((await handlers['wallet:confirm-signing']({}, 'wallet-send', null, TX)).success).toBe(true);
      } finally {
        delete globalThis.__unsendableChains;
      }
    });

    // #1599: the chrome says which account it reviewed the send on; main
    // asks for nothing when its own active account is another.
    test("a wallet send reviewed on another account than main's active one is refused before anything is asked", async () => {
      getActiveWalletIndex.mockReturnValue(11); // another window switched main to the Ledger
      mockWalletApprovals.confirm.mockClear();
      const moved = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, TX, {
        expectAccount: { index: 0, address: '0x' + '00'.repeat(20) },
      });
      expect(moved).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
      expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
      // The same index under another address (a record replaced): refused too.
      const replaced = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, TX, {
        expectAccount: { index: 11, address: '0x' + '22'.repeat(20) },
      });
      expect(replaced).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
      expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
      // Main's own account named: asked as before.
      const same = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, TX, {
        expectAccount: { index: 11, address: '0x' + '11'.repeat(20) },
      });
      expect(same).toMatchObject({ success: true });
      expect(mockWalletApprovals.confirm).toHaveBeenCalledTimes(1);
    });

    test('main binds the active account, whatever index the renderer names', async () => {
      getActiveWalletIndex.mockReturnValue(4);
      const confirmation = await mint('wallet-send', 9, TX);
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation });
      expect(result).toMatchObject({ success: true });
      expect(getSigner.mock.calls.map(([index]) => index)).toEqual([4]);
    });

    // Codex's eighth look at #1566: the active account is the core's, never
    // main's own reading of the file (a failed read used to be account 0):
    // the token binds it and the send signs as it; a core that can't read
    // its accounts sends nothing.
    test("the core's active account binds and signs, never the one main reads", async () => {
      const { metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');
      mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet', type: 'mnemonic' }, { index: 2, name: 'Spare', type: 'mnemonic' }], { activeWalletIndex: 2 });
      getActiveWalletIndex.mockReturnValue(0);
      const confirmation = await mint('wallet-send', null, TX);
      const issues = mockApprovals.calls.filter(({ method }) => method === 'approval.issue');
      expect(issues.at(-1).params).toMatchObject({ kind: 'wallet-send', account: 2 });
      await expect(handlers['wallet:send-transaction']({}, TX, {}, { confirmation })).resolves.toMatchObject({ success: true });
      expect(getSigner.mock.calls.map(([index]) => index)).toEqual([2]);
      const again = await mint('wallet-send', null, TX);
      mockAccounts.meta = SET_ASIDE;
      const sent = signAndRecord.mock.calls.length;
      await expect(handlers['wallet:send-transaction']({}, TX, {}, { confirmation: again })).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/^Freedom couldn't read the wallet's accounts right now/),
      });
      expect(signAndRecord).toHaveBeenCalledTimes(sent);
    });

    // Codex's ninth look at #1566: the panel showed the locked account by
    // the address its record stores (A); the vault is unlocked before the
    // send, and the key at that index is another (B). Nothing is signed or
    // sent: the account no longer signs as the one approved.
    test('a send approved for A, the account unlocked to another key B: nothing signed or sent', async () => {
      const { metaOf } = require('../../../test/helpers/accounts-resolve-core');
      const A = '0x' + '1a'.repeat(20);
      mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet', type: 'mnemonic', address: A }]);
      // The panel shows main's view of the account: A, while locked.
      mockWalletApprovals.confirm.mockImplementation(async (request, onApproved) =>
        Object.defineProperty({ ...(await onApproved({ feeAcknowledged: false })), approved: true }, 'account', {
          value: { index: 0, address: require('ethers').getAddress(A), type: 'mnemonic' },
          enumerable: false,
        })
      );
      const confirmation = await mint('wallet-send', null, TX);
      // Still as shown: the send goes, its signer told the account approved
      // (`expect`, which the core takes once pinned at 0.48.0).
      await expect(handlers['wallet:send-transaction']({}, TX, {}, { confirmation })).resolves.toMatchObject({ success: true });
      expect(getSigner.mock.calls.at(-1)[1]).toMatchObject({ expect: { address: require('ethers').getAddress(A), kind: 'vault' } });
      getSigner.mockClear();
      signAndRecord.mockClear();
      signedTxs = [];
      const again = await mint('wallet-send', null, TX);
      mockAccounts.unlocked = true;
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { confirmation: again });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/^This account signs as another address than the one you approved/) });
      expect(signAndRecord).not.toHaveBeenCalled();
      expect(signedTxs).toEqual([]);
    });

    test('a wallet send has no auto-approve, whatever rule the site holds in the core', async () => {
      dappPermissions.getPermission.mockReturnValue({ walletIndex: 0 });
      // The site's limited rule for this very call (design 0012, Q9).
      mockApprovals.dapp.connect(SITE, 0, 100);
      mockApprovals.dapp.allowTransaction(SITE, TX.to, TX.data.slice(0, 10), 100, '0');
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { autoApprove: SITE });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(signAndRecord).not.toHaveBeenCalled();
    });

    test('a wallet send has no rule to claim either', async () => {
      const result = await handlers['wallet:send-transaction']({}, TX, {}, { autoApprove: SITE, webContentsId: 12 });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(signAndRecord).not.toHaveBeenCalled();
    });
  });

  // freedom-core design 0011: a page's sends, signatures and chain reads
  // are main's (page/page-sends.js, page/page-signing.js), and the chrome's
  // old route into them is gone (PRQ-9).
  test("the chrome's old page-request channels are gone", () => {
    for (const channel of [
      'wallet:dapp-send-transaction',
      'wallet:sign-message',
      'wallet:sign-typed-data',
      'wallet:typed-data-view',
      'wallet:message-view',
      'wallet:safe-message-start',
      'wallet:safe-message-complete',
      'wallet:chain-request',
      'wallet:proxy-rpc',
    ]) {
      expect(Object.keys(handlers)).not.toContain(channel);
    }
  });

  // freedom-core design 0011, PRQ-5b: a page's send, from a Safe account
  // too, is served by main (page/page-sends.js), whose own issuer mints its
  // token and which reads the site's contract rule itself. The chrome gets
  // no dApp-send token, and no IPC records a rule.
  describe('a dApp send', () => {
    const { checkAtApproval } = require('./fee-check');

    test('the chrome gets no dApp-send token: nothing issued, and no fee judged', async () => {
      checkAtApproval.mockClear();
      const result = await handlers['wallet:confirm-signing']({}, 'dapp-send', 2, { ...TX, origin: SITE });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(result.token).toBeUndefined();
      expect(outstanding()).toBe(0);
      expect(checkAtApproval).not.toHaveBeenCalled();
    });

    test('no IPC channel adds an auto-approve rule on its own', () => {
      expect(Object.keys(handlers)).not.toContain('dapp:add-tx-auto-approve');
    });
  });

  const TYPED = {
    domain: { name: 'App', chainId: 100 },
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }],
      Order: [{ name: 'a', type: 'uint256' }],
    },
    primaryType: 'Order',
    message: { a: 1 },
  };

  // freedom-core design 0011, PRQ-5a: a page's personal_sign and typed data,
  // from a Safe account too, are served by main (page/page-signing.js),
  // whose own issuer mints their tokens. The chrome gets none.
  describe.each([
    ['sign-message', '0x68656c6c6f'],
    ['sign-typed-data', TYPED],
  ])('%s', (kind, payload) => {
    const { vaultBackend } = require('../core/vault-backend');

    test('the chrome gets no token of this kind', async () => {
      vaultBackend.typedDataView.mockClear();
      const result = await handlers['wallet:confirm-signing']({}, kind, 0, payload);
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(result.token).toBeUndefined();
      expect(outstanding()).toBe(0);
      expect(vaultBackend.typedDataView).not.toHaveBeenCalled();
    });
  });

  describe('the fee check at confirmation', () => {
    const feeCheck = require('./fee-check');
    const verdict = (fields) => ({
      maxCost: '1050000000000000',
      comparable: true,
      ratio: '1',
      above: false,
      oneEndpoint: false,
      basis: 'header',
      autoApprove: true,
      askAgain: false,
      ...fields,
    });

    beforeEach(() => {
      feeCheck.checkAtApproval.mockReset().mockImplementation(async () => verdict());
      feeCheck.checkFees.mockReset().mockImplementation(async () => verdict());
    });

    test('wallet:fee-check answers the verdict for the screen to show', async () => {
      feeCheck.checkFees.mockResolvedValue(verdict({ ratio: '20', above: true, autoApprove: false }));
      await expect(handlers['wallet:fee-check']({}, TX)).resolves.toEqual({
        success: true,
        feeCheck: verdict({ ratio: '20', above: true, autoApprove: false }),
      });
      expect(feeCheck.checkFees).toHaveBeenCalledWith(TX);
    });

    test("Safe payments and a phone's own payments have no fee to check", async () => {
      // A Safe send's confirmation is the core's (prepared, approved, minted).
      await mint('safe-send', 7, { tx: { to: TX.to, value: '0', data: '0x' }, chainId: 100 });
      // A phone picks and pays its own fee: main signs nothing, and the
      // panel checks no fee for it.
      getActiveWalletIndex.mockReturnValue(1000001);
      await mint('wallet-send', null, TX);
      expect(mockWalletApprovals.confirm.mock.calls.map(([request]) => request.feeChecked)).toEqual([false]);
      // An account main signs for: the panel checks the fee.
      getActiveWalletIndex.mockReturnValue(0);
      await mint('wallet-send', null, TX);
      expect(mockWalletApprovals.confirm.mock.calls.map(([request]) => request.feeChecked)).toEqual([false, true]);
      expect(feeCheck.checkAtApproval).not.toHaveBeenCalled();
    });

    // The chrome's own word on the fee counts for nothing (design 0005, A;
    // 0011, APS-3): main's handler takes no acknowledgement, so a fee above
    // the threshold is asked again in the panel whatever the caller passes,
    // and a rejection there mints nothing.
    test("a caller's fee acknowledgement is ignored: the panel asks again, and its rejection mints nothing", async () => {
      const { createWalletApprovals } = jest.requireActual('../approvals/wallet-approvals');
      const above = verdict({ ratio: '20', above: true, autoApprove: false });
      feeCheck.checkFees.mockResolvedValue(above);
      // Above the threshold at the press, until confirmed again.
      feeCheck.checkAtApproval.mockImplementation(async (_tx, { acknowledged }) =>
        acknowledged ? verdict({ ratio: '20', above: true }) : { ...above, askAgain: true }
      );
      const prompts = [];
      mockWalletApprovals = createWalletApprovals({
        // The panel: the first prompt approved, the one shown again rejected.
        walletPrompt: async (windowId, spec) => {
          prompts.push({ windowId, view: spec.view });
          return prompts.length === 1 ? { approve: true, choices: {} } : { approve: false };
        },
        chromeWindowOf: () => 1,
        checkFees: (tx) => feeCheck.checkFees(tx),
        checkAtApproval: (tx, options) => feeCheck.checkAtApproval(tx, options),
      });
      const tokensBefore = outstanding();
      const answer = await handlers['wallet:confirm-signing']({ sender: { id: 501 } }, 'wallet-send', null, TX, {
        feeAcknowledged: true,
      });
      expect(answer).toEqual({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' });
      // Asked, then asked again saying so; nothing minted.
      expect(prompts.map((prompt) => prompt.view.feeAskAgain)).toEqual([false, true]);
      expect(feeCheck.checkAtApproval.mock.calls.map(([, options]) => options)).toEqual([{ acknowledged: false }]);
      expect(outstanding()).toBe(tokensBefore);
      expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
    });

    // Main never signs a fee the user didn't see: a confirmed send without
    // its own fees would be given today's after its confirmation.
    test("a send whose fee wasn't shown is refused, with nothing signed", async () => {
      const { gasPrice: _shown, ...noFee } = TX;
      const halfFee = { ...noFee, maxFeePerGas: '2000000000' };
      const zeroFee = { ...noFee, gasPrice: 0 };
      for (const tx of [noFee, halfFee, zeroFee]) {
        const sent = await handlers['wallet:send-transaction'](
          {}, tx, {}, { confirmation: await mint('wallet-send', null, tx) });
        expect(sent).toEqual({
          success: false,
          code: 'FEE_NOT_SHOWN',
          error: "This payment's network fee wasn't shown, so nothing was signed. Review it again.",
        });
      }
      expect(signAndRecord).not.toHaveBeenCalled();
      // A phone picks its own fee: the core's account is a phone's, and
      // its signer sends itself.
      getActiveWalletIndex.mockReturnValue(1000001);
      getSigner.mockResolvedValue({ sendTransaction: jest.fn() });
      const phone = await handlers['wallet:send-transaction'](
        {}, noFee, {}, { confirmation: await mint('wallet-send', null, noFee) });
      expect(phone).toMatchObject({ success: true });
    });
  });

  // freedom-core design 0011, APS-3: the wallet's own kinds are minted only on the user's approval in the
  // window's panel, of main's view of exactly the request bound.
  describe('the wallet\'s own kinds, in the approvals document', () => {
    afterEach(() => {
      mockWalletApprovals = mockApprovingPanel();
    });

    test('a token only once the panel approves; none when it doesn\'t; a bad request asks nothing', async () => {
      const feeCheck = require('./fee-check');
      feeCheck.checkAtApproval.mockClear();
      const asked = [];
      let answer = { approved: true };
      let mintedBeforeAnswer = null;
      mockWalletApprovals = {
        // As wallet-approvals.js: the token is minted on the approval,
        // before the panel's decision is answered.
        confirm: jest.fn(async (request, onApproved) => {
          asked.push(request);
          if (!answer.approved) return answer;
          const tokensBefore = outstanding();
          const minted = await onApproved();
          mintedBeforeAnswer = outstanding() === tokensBefore + 1;
          return { ...minted, approved: true };
        }),
      };
      const chromeEvent = { sender: { id: 501 } };
      const tokensBefore = outstanding();
      const approved = await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, TX);
      expect(approved).toMatchObject({ success: true, token: expect.any(String), expiresAt: expect.any(Number) });
      expect(mintedBeforeAnswer).toBe(true);
      // With main's check of the send's token (freedom-core #784).
      expect(asked).toEqual([{ sender: chromeEvent.sender, kind: 'wallet-send', index: 0, payload: TX, feeChecked: true, current: expect.any(Function) }]);
      // The fee is asked in the panel: the chrome's acknowledgement isn't read.
      expect(feeCheck.checkAtApproval).not.toHaveBeenCalled();
      expect(outstanding()).toBe(tokensBefore + 1);

      answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
      expect(await handlers['wallet:confirm-signing'](chromeEvent, 'intent-close', null, { intentId: 'intent-123', chainId: 100, sender: TX.to, nonce: 1, hashes: [`0x${'ab'.repeat(32)}`] })).toEqual({
        success: false,
        error: 'User rejected the request',
        code: 'USER_REJECTED',
      });
      expect(outstanding()).toBe(tokensBefore + 1);

      // A request the token couldn't bind is refused before anyone is asked.
      const before = asked.length;
      expect(await handlers['wallet:confirm-signing'](chromeEvent, 'intent-resend', null, { intentId: 'x', chainId: 100 })).toMatchObject({ success: false });
      expect(asked).toHaveLength(before);
      // The page kinds stay refused, unasked.
      expect(await handlers['wallet:confirm-signing'](chromeEvent, 'dapp-send', 0, TX)).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(asked).toHaveLength(before);
    });

    // freedom-core #784 (Codex on freedom-browser #1663, A2 and B1): a send
    // names the token its atomic units were computed from; main asks for it
    // only while that is the wallet's token now, right before the prompt and
    // again last before the mint (wallet-approvals.js runs `current` there,
    // as this stand-in does).
    test("a send whose token changed: refused before it is asked, or on the approval before anything is minted", async () => {
      const asked = [];
      let current = true;
      mockAssets.current = jest.fn(() => current);
      mockWalletApprovals = {
        confirm: jest.fn(async (request, onApproved) => {
          asked.push(request);
          request.current();
          // The list changes while the panel is up.
          current = false;
          request.current();
          return { ...(await onApproved()), approved: true };
        }),
      };
      try {
        const chromeEvent = { sender: { id: 501 } };
        const asset = { chainId: TX.chainId, address: null, decimals: 18, symbol: 'xDAI' };
        const tokensBefore = outstanding();
        const late = await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, TX, { asset });
        expect(late).toMatchObject({ success: false, code: 'ASSET_CHANGED', error: expect.stringContaining('details changed') });
        expect(asked).toHaveLength(1);
        expect(outstanding()).toBe(tokensBefore);
        // TX calls approve(), not transfer(): what it moves is its native
        // value, on the send's chain.
        expect(mockAssets.current).toHaveBeenCalledWith(asset, { chainId: TX.chainId, contract: null });
        // Already changed: nothing is asked at all.
        const refused = await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, TX, { asset });
        expect(refused).toMatchObject({ success: false, code: 'ASSET_CHANGED' });
        expect(asked).toHaveLength(1);
      } finally {
        mockAssets.current = () => true;
      }
    });

    // Codex on freedom-browser #1663, B4: which asset a send moves is read
    // from main's own transaction, never from the metadata a window sends
    // with it: an ERC-20 transfer's data names its contract, a send without
    // it is native. A window naming another asset gets nothing asked or
    // minted, and neither does a transfer that also carries a native value.
    test('the asset is the one the transaction moves: ERC-20 transfer data with native metadata asks nothing', async () => {
      const asked = [];
      // The token registry's check of the contract, as token-registry.js
      // has it (its decimals' part: token-registry.test.js).
      mockAssets.current = jest.fn((asset, { contract }) =>
        !asset ? false : contract === null ? asset.address === null : typeof contract === 'string' && asset.address?.toLowerCase() === contract.toLowerCase()
      );
      mockWalletApprovals = {
        confirm: jest.fn(async (request, onApproved) => {
          asked.push(request);
          request.current();
          return { ...(await onApproved()), approved: true };
        }),
      };
      try {
        const chromeEvent = { sender: { id: 501 } };
        const USDC = '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83';
        const usdc = { chainId: 100, address: USDC, decimals: 6, symbol: 'USDC' };
        const xdai = { chainId: 100, address: null, decimals: 18, symbol: 'xDAI' };
        const recipient = '2222222222222222222222222222222222222222';
        const transfer = {
          ...TX,
          to: USDC,
          value: '0',
          data: `0xa9059cbb${'0'.repeat(24)}${recipient}${(10n ** 6n).toString(16).padStart(64, '0')}`,
        };
        const native = { ...TX, to: `0x${recipient}`, value: '1000000000000000000', data: '0x' };
        const tokensBefore = outstanding();
        // ERC-20 transfer data, named as the native currency: refused.
        expect(await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, transfer, { asset: xdai })).toMatchObject({
          success: false,
          code: 'ASSET_CHANGED',
        });
        expect(mockAssets.current).toHaveBeenCalledWith(xdai, { chainId: 100, contract: USDC });
        // A native send named as a token: refused.
        expect(await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, native, { asset: usdc })).toMatchObject({
          success: false,
          code: 'ASSET_CHANGED',
        });
        // A transfer with a native value beside it: no one asset covers it.
        mockAssets.current.mockClear();
        expect(
          await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, { ...transfer, value: '1' }, { asset: usdc })
        ).toMatchObject({ success: false, code: 'ASSET_CHANGED' });
        expect(mockAssets.current).not.toHaveBeenCalled();
        // No asset named at all: refused.
        expect(await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, native)).toMatchObject({ success: false, code: 'ASSET_CHANGED' });
        expect(asked).toHaveLength(0);
        expect(outstanding()).toBe(tokensBefore);
        // Each with its own asset: asked, and minted.
        expect(await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, transfer, { asset: usdc })).toMatchObject({ success: true });
        expect(await handlers['wallet:confirm-signing'](chromeEvent, 'wallet-send', null, native, { asset: xdai })).toMatchObject({ success: true });
        expect(asked).toHaveLength(2);
      } finally {
        mockAssets.current = () => true;
      }
    });
  });

  // Audit M1: the user's own tab a run adopts is driven like the tabs it
  // creates, so it must be held in Agent custody the same way.
  test('a run that adopts the user tab with "Allow website interactions" cannot use dApp auto-approve rules until the user takes it back', async () => {
    const { FreedomAgentService } = require('../agent/freedom-agent-service');
    const { createOriginScopedAutomationController } = require('../automation/origin-scoped-controller');
    const { OPERATIONS } = require('../automation/contract/operations');
    const { setAgentPageCustody, isAgentPage } = require('./agent-tab-custody');
    const page = guests.get(12);
    const envelope = (result) => ({
      ok: true, runtimeId: 'r', contextId: 'c', tabId: 'tab_user', navigationId: 1, result,
    });
    const controller = {
      execute: jest.fn(async (operation) => envelope(operation === OPERATIONS.SNAPSHOT
        ? { elements: [{ ref: 'ref_swap', role: 'button', name: 'Swap' }] }
        : { tab: { tabId: 'tab_user', url: `${SITE}/swap`, navigationId: 1, available: true } })),
      inspectAction: jest.fn(async () => envelope({ label: 'Swap' })),
      markPageControlled: jest.fn(),
      releasePageControl: jest.fn(),
      setPageAgentCustody: jest.fn((tabId, owned) => tabId === 'tab_user' && setAgentPageCustody(page, owned)),
    };
    let scoped;
    let finishTurn;
    const session = {
      subscribe: jest.fn(() => () => {}),
      prompt: jest.fn(() => new Promise((resolve) => { finishTurn = resolve; })),
      sendCustomMessage: jest.fn(async () => {}),
      steer: jest.fn(async () => {}),
      clearQueue: jest.fn(() => ({ steering: [], followUp: [] })),
      abort: jest.fn(async () => finishTurn?.()),
      dispose: jest.fn(),
    };
    const service = new FreedomAgentService({
      controller,
      loadSdk: jest.fn(async () => ({})),
      createControllerScope: async (options) => {
        scoped = await createOriginScopedAutomationController(options);
        return scoped;
      },
      createTools: jest.fn(async () => []),
      createSession: jest.fn(async () => ({ session })),
      effectClassifier: { classify: jest.fn(async () => ({ effect: 'read', confidence: 1 })) },
      accessReviewer: { review: jest.fn(async () => ({ decision: 'ask_user' })) },
      interactionClassifier: { classify: jest.fn(async () => ({
        kind: 'ordinary', confidence: 1, summary: 'Swap.', uncertainties: [],
      })) },
      runIdFactory: () => 'run_adopted',
      conversationIdFactory: () => 'conversation_adopted',
      now: () => 1_000,
    });
    // Main reads custody live for a page's request before any standing rule
    // answers it (freedom-core design 0011, page/page-sends.js and
    // page/page-signing.js): the tab's custody, as main reads it.
    const { guestInCustody } = require('../page/page-custody');
    const ruleMayAnswer = () => !guestInCustody(12);

    try {
      await service.start({
        prompt: 'Swap on this page', tabId: 'tab_user', approvalMode: 'allow_website_interactions',
        model: { id: 'model_test', provider: 'test' }, modelRuntime: {},
        createWorkspacePage: jest.fn(async () => 'tab_fresh'),
      });
      // The model's click on the adopted page needs no approval in this mode...
      await scoped.execute(OPERATIONS.SNAPSHOT, { tabId: 'tab_user' });
      expect(await scoped.execute(OPERATIONS.CLICK, { tabId: 'tab_user', ref: 'ref_swap' }))
        .toMatchObject({ ok: true });
      expect(controller.execute).toHaveBeenCalledWith(OPERATIONS.CLICK, expect.anything(), expect.anything());
      // ...so whatever the page then asks for, no site rule answers for it.
      expect(isAgentPage(page)).toBe(true);
      expect(ruleMayAnswer()).toBe(false);

      // Ending the turn does not hand the tab back; only the user does.
      finishTurn();
      await service.waitForIdle();
      expect(ruleMayAnswer()).toBe(false);
      await expect(service.claimTab('tab_user')).resolves.toBe(true);
      expect(isAgentPage(page)).toBe(false);
      expect(ruleMayAnswer()).toBe(true);
    } finally {
      setAgentPageCustody(page, false);
      await service.dispose();
    }
  });

  describe('Safe handlers', () => {
    const SAFE_TX = { to: TX.to, value: '5', data: '0x' };

    // Review of #788, round 3: a dApp's SafeTx is confirmed for its site,
    // which its payment is recorded under and whose turn it takes (D12).
    // freedom-core design 0011, PRQ-5b: a dApp's SafeTx is main's, minted
    // for the requester's key (page/page-sends.js). The chrome gets no
    // safe-send token that names a site, and starts no SafeTx for one.
    test("the chrome gets no Safe-send token for a site, and starts no site's SafeTx", async () => {
      const refused = await handlers['wallet:confirm-signing']({}, 'safe-send', 7, {
        tx: SAFE_TX,
        chainId: 100,
        origin: SITE,
      });
      expect(refused).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(outstanding()).toBe(0);
      // A page's token (the core mints a site's Safe send for its page) is
      // never presented here: refused before anything is proposed.
      await expect(
        handlers['wallet:safe-send']({}, 7, SAFE_TX, { site: SITE }, 100, { confirmation: 'page-token' })
      ).resolves.toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      // Nor does a site's display ride on the wallet's own token.
      const own = await mint('safe-send', 7, { tx: SAFE_TX, chainId: 100 });
      await expect(
        handlers['wallet:safe-send']({}, 7, SAFE_TX, { site: SITE }, 100, { confirmation: own })
      ).resolves.toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(proposeSafeSend).not.toHaveBeenCalled();
      // The wallet's own SafeTx has no site, and is proposed.
      await expect(
        handlers['wallet:safe-send']({}, 7, SAFE_TX, { recipientName: null }, 100, {
          confirmation: await mint('safe-send', 7, { tx: SAFE_TX, chainId: 100 }),
        })
      ).resolves.toMatchObject({ success: true });
      expect(proposeSafeSend).toHaveBeenLastCalledWith(expect.objectContaining({ display: { recipientName: null } }));
    });

    test('a locked vault reaches the renderer as VAULT_LOCKED, whatever the core calls it', async () => {
      // The identity core's errors carry their own code; the renderer walks
      // the user through unlock only on VAULT_LOCKED.
      const locked = () => Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
      const { activateSafe } = require('./safe/core-accounts');
      activateSafe.mockRejectedValueOnce(locked());
      await expect(handlers['wallet:activate-safe']({}, 7)).resolves.toMatchObject({
        success: false,
        code: 'VAULT_LOCKED',
      });
      proposeSafeSend.mockRejectedValueOnce(locked());
      const confirmation = await mint('safe-send', 7, { tx: SAFE_TX, chainId: 100 });
      await expect(
        handlers['wallet:safe-send']({}, 7, SAFE_TX, {}, 100, { confirmation })
      ).resolves.toMatchObject({ success: false, code: 'VAULT_LOCKED' });
      // Other codes pass through unchanged.
      activateSafe.mockRejectedValueOnce(Object.assign(new Error('Needs funds'), { code: 'NEEDS_FUNDS' }));
      await expect(handlers['wallet:activate-safe']({}, 7)).resolves.toMatchObject({
        code: 'NEEDS_FUNDS',
      });
    });

    // freedom-core design 0011, PRQ-5a: main opens a page's Safe message
    // session itself (page/page-signing.js). The chrome gets no token for
    // one.
    test('the chrome gets no safe-message token', async () => {
      const request = { method: 'personal_sign', params: ['0xdead', '0xsafe'] };
      const minted = await handlers['wallet:confirm-signing']({}, 'safe-message', 7, request);
      expect(minted).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(minted.token).toBeUndefined();
      expect(outstanding()).toBe(0);
    });
  });

  // The core spends these at the payment's `x402.authorize` (X402-2), which
  // x402:approve has sign-flow.js present for main's record of the payment
  // and the active account: so that is the account the confirmation binds.
  const X402_PAYMENT = {
    webContentsId: 42,
    detectionId: 'req-9100',
    url: 'https://api.example/article',
    acceptIndex: 0,
    accept: {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '10000',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    },
    grant: null,
  };
  // The card that mints it is the sidebar of the window hosting the tab.
  const mintX402 = async (index, payload = X402_PAYMENT, event = AUTO) => {
    const result = await handlers['wallet:confirm-signing'](event, 'x402-payment', index, payload);
    expect(result.success).toBe(true);
    return result.token;
  };
  // The token presented as sign-flow.js presents it, for `account` and
  // `payment`: the core pays it, or refuses with its reason.
  const payWith = async (token, account, payment = X402_PAYMENT) => {
    const confirmation = confirmations.confirmationFor(token, 'x402-payment', account, payment);
    const { detection, accept_index: acceptIndex, accept, grant } = confirmation.payload;
    const accepts = [];
    accepts[acceptIndex] = accept;
    try {
      await mockApprovals.x402.authorize({
        account: confirmation.account,
        detection,
        requirements: { x402Version: 2, accepts },
        authorization: { token },
        accept_index: acceptIndex,
        ...(grant ? { grant } : {}),
      });
      return 'paid';
    } catch (err) {
      return err.data?.reason ?? err.message;
    }
  };

  test('an x402-payment confirmation binds the active account, whatever index the renderer names', async () => {
    const feeCheck = require('./fee-check');
    feeCheck.checkAtApproval.mockClear();
    guest(42, 'https://api.example/article');
    getActiveWalletIndex.mockReturnValue(4);
    const token = await mintX402(9);
    expect(feeCheck.checkAtApproval).not.toHaveBeenCalled();
    // Minted by the core, from main itself, for the active account.
    const issued = mockApprovals.calls.filter(({ method }) => method === 'approval.issue');
    expect(issued).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ kind: 'x402-payment', account: 4 }), page: null }),
    ]);
    expect(await payWith(token, 9)).toBe('mismatch');

    const again = await mintX402(9);
    expect(await payWith(again, 4)).toBe('paid');
  });

  // Codex's third review of #1599: an x402 card names the account it was
  // read for; main asks for nothing on another one, or for a card read with
  // none.
  test('an x402-payment confirmation for a card read on another account, or on none, is refused before anything is asked', async () => {
    guest(42, 'https://api.example/article');
    getActiveWalletIndex.mockReturnValue(4);
    const asked = () => mockApprovals.calls.filter(({ method }) => method === 'approval.issue').length;
    const before = asked();
    for (const expectAccount of [{ index: 0, address: '0x' + '0a'.repeat(20) }, null]) {
      const result = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', null, X402_PAYMENT, { expectAccount });
      expect(result).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    }
    expect(asked()).toBe(before);
    // The card read for main's account, named by its index and address, is
    // asked as before; the same index with another address is not.
    getActiveWalletIndex.mockReturnValue(11);
    const otherAddress = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', null, X402_PAYMENT, { expectAccount: { index: 11, address: '0x' + '12'.repeat(20) } });
    expect(otherAddress).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    expect(asked()).toBe(before);
    const same = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', null, X402_PAYMENT, { expectAccount: { index: 11, address: '0x' + '11'.repeat(20) } });
    expect(same.success).toBe(true);
    expect(asked()).toBe(before + 1);
  });

  test("an x402-payment confirmation is minted only by the window hosting the payment's tab", async () => {
    const refusal = { success: false, error: 'This payment is not on a tab of this window' };
    // Another window's tab.
    guest(42, 'https://api.example/article', { host: { id: 2 } });
    expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual(refusal);
    // A tab that is closing, and one that is gone.
    guest(42, 'https://api.example/article', { destroyed: true });
    expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual(refusal);
    guests.delete(42);
    expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual(refusal);
    // No tab named, or a sender that names no window.
    guest(42, 'https://api.example/article');
    expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, { ...X402_PAYMENT, webContentsId: undefined }))
      .toEqual(refusal);
    expect(await handlers['wallet:confirm-signing']({}, 'x402-payment', 0, X402_PAYMENT)).toEqual(refusal);
    expect(outstanding()).toBe(0);

    // The hosting window's sidebar gets its token.
    const token = await mintX402(0);
    expect(await payWith(token, 0)).toBe('paid');
  });

  // X402-2: a cap's amount and window are the core's, widened only by a
  // payment's token that binds the new cap. An edit's token is refused,
  // from any window, with nothing minted.
  test('an x402 cap edit is refused, and no token minted', async () => {
    const edit = { origin: 'https://pay.example', chainId: 8453, asset: '0xabc', capAmount: '20000000' };
    for (const event of [AUTO, {}]) {
      expect(await handlers['wallet:confirm-signing'](event, 'x402-cap-update', null, edit)).toEqual({
        success: false,
        error: expect.stringMatching(/can only be lowered here/),
        code: 'SIGNING_NOT_CONFIRMED',
      });
    }
    expect(mockApprovals.calls).toEqual([]);
    expect(outstanding()).toBe(0);
  });

  // freedom-core design 0011, APS-5: the chrome mints no x402 token on its
  // own word either.
  describe('x402\'s kinds, in the approvals document', () => {
    const MAIN_ACCEPT = { ...X402_PAYMENT.accept, amount: '25000' };
    let asked;
    let answer;
    beforeEach(() => {
      asked = [];
      answer = { approved: true };
      mockWalletApprovals = {
        confirm: jest.fn(async (request, onApproved) => {
          asked.push(request);
          if (!answer.approved) return answer;
          return { ...(await onApproved()), approved: true };
        }),
      };
      // Main's record: its own entry at the index, whatever the chrome sent.
      mockX402Record.build = (_sender, payload) => ({ ...X402_PAYMENT, accept: MAIN_ACCEPT, grant: payload.grant ?? null });
      guest(42, 'https://api.example/article');
      getActiveWalletIndex.mockReturnValue(0);
    });
    afterEach(() => {
      mockWalletApprovals = mockApprovingPanel();
      mockX402Record.build = (_sender, payload) => payload;
    });

    // Codex on freedom-browser #1663, B1: the card's 10 USDC cap computed
    // with 18 decimals; the token becomes 6 while the panel shows it. Main
    // checks the card's token against its entry again before the mint
    // (wallet-approvals.js runs `current` there, as this stand-in does):
    // nothing reaches the core's approval.issue.
    test('a token changed while the panel shows the cap: nothing minted', async () => {
      let changed = false;
      mockX402Record.assetCheck = jest.fn(() => {
        if (changed) throw Object.assign(new Error("This token's details changed since it was reviewed, so nothing was approved. Review it again."), { code: 'ASSET_CHANGED' });
      });
      mockWalletApprovals = {
        confirm: jest.fn(async (request, onApproved) => {
          asked.push(request);
          request.current();
          changed = true;
          request.current();
          return { ...(await onApproved()), approved: true };
        }),
      };
      try {
        const asset = { chainId: 8453, address: MAIN_ACCEPT.asset, decimals: 18, symbol: 'USDC' };
        const grant = { capAmount: '10000000000000000000', windowSeconds: 86400 };
        const issued = mockApprovals.calls.filter((call) => call.method === 'approval.issue').length;
        const result = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, { ...X402_PAYMENT, grant }, { asset });
        expect(result).toMatchObject({ success: false, code: 'ASSET_CHANGED' });
        expect(asked).toHaveLength(1);
        // The card's token went to main's check, with the card's options.
        expect(mockX402Record.assetCheck).toHaveBeenCalledWith({ asset });
        expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toHaveLength(issued);
        expect(outstanding()).toBe(0);
      } finally {
        mockX402Record.assetCheck = () => {};
      }
    });

    test('a payment asks the panel with main\'s record, and only its approval mints', async () => {
      const chrome = { ...X402_PAYMENT, accept: { ...X402_PAYMENT.accept, amount: '1' } };
      const result = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 9, chrome);
      expect(result).toMatchObject({ success: true, token: expect.any(String) });
      expect(asked).toEqual([
        {
          sender: CHROME,
          kind: 'x402-payment',
          index: 0,
          payload: { ...X402_PAYMENT, accept: MAIN_ACCEPT },
          feeChecked: false,
          // main's check of the card's token against its entry (freedom-core #784)
          current: expect.any(Function),
        },
      ]);
      // The token binds main's entry, which x402:approve rebuilds; not the chrome's.
      expect(await payWith(result.token, 0, chrome)).toBe('mismatch');
      const again = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, chrome);
      expect(await payWith(again.token, 0, { ...X402_PAYMENT, accept: MAIN_ACCEPT })).toBe('paid');

      // Rejected in the panel: no token.
      answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
      const tokensBefore = outstanding();
      expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual({
        success: false,
        error: 'User rejected the request',
        code: 'USER_REJECTED',
      });
      expect(outstanding()).toBe(tokensBefore);
    });

    // Codex on freedom-core #770: a manual V2 payment in an asset outside the
    // wallet's token list is main's to refuse before the prompt, which
    // paymentApprovalRequest does (x402/ipc.test.js, "outside the token
    // list"): the panel is never asked and no token is minted.
    test('a payment in an asset outside the token list asks nothing and mints nothing', async () => {
      mockX402Record.build = () => {
        throw new Error('Refusing to pay: this site asks for an asset Freedom does not recognise');
      };
      expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual({
        success: false,
        error: 'Refusing to pay: this site asks for an asset Freedom does not recognise',
      });
      expect(asked).toEqual([]);
      expect(outstanding()).toBe(0);
    });

    test('a payment main can\'t find as asked, or on another window\'s tab, asks nothing', async () => {
      mockX402Record.build = () => {
        throw new Error('Approval is stale — the detection has been superseded');
      };
      expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toEqual({
        success: false,
        error: 'Approval is stale — the detection has been superseded',
      });
      guest(42, 'https://api.example/article', { host: { id: 2 } });
      expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT)).toMatchObject({ success: false });
      expect(asked).toEqual([]);
      expect(outstanding()).toBe(0);
    });

    // #1599: x402's refusal codes ride through, so the card hands over to
    // the tab's own payment; another error's code does not.
    test.each([
      ['X402_SUPERSEDED', { code: 'X402_SUPERSEDED' }],
      ['X402_STALE_AUTO_PAY', { code: 'X402_STALE_AUTO_PAY' }],
      ['something else', {}],
    ])("main's refusal of the payment (%s) says its code to the card when it is x402's", async (code, expected) => {
      mockX402Record.build = () => {
        throw Object.assign(new Error('Not this payment'), { code: code === 'something else' ? 'EOTHER' : code });
      };
      const result = await handlers['wallet:confirm-signing'](AUTO, 'x402-payment', 0, X402_PAYMENT);
      expect(result).toEqual({ success: false, error: 'Not this payment', ...expected });
      expect(asked).toEqual([]);
    });

    test('a cap\'s edit is refused before the panel is asked (X402-2)', async () => {
      const edit = { origin: 'https://pay.example', chainId: 8453, asset: '0xabc', capAmount: '20000000' };
      expect(await handlers['wallet:confirm-signing'](AUTO, 'x402-cap-update', null, edit)).toMatchObject({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
      });
      expect(asked).toEqual([]);
      expect(outstanding()).toBe(0);
    });
  });

  // freedom-browser #1566, option B: the account a wallet send, a manual
  // x402 payment, a sign-in or an intent replacement signs with is the
  // identity core's answer (`accounts.resolve`, wallet/account-resolve.js),
  // asked before the panel asks anything. What signing would refuse, or
  // accounts the core can't read now, ask nothing and mint nothing (the
  // earlier branch read main's own snapshot of vault-meta.json for this).
  // A vault account the lock alone stops goes on: its signature offers the
  // unlock.
  describe("wallet:confirm-signing's account is the core's answer (#1566, option B)", () => {
    const { SET_ASIDE, metaOf } = require('../../../test/helpers/accounts-resolve-core');
    const walletApprovals = require('../approvals/wallet-approvals');
    const intercept = require('../siwe-auth/intercept');
    const NOT_CONFIRMED = 'SIGNING_NOT_CONFIRMED';
    const SENDER = '0x' + '33'.repeat(20);
    const vault = (index, fields = {}) => ({ index, name: `Account ${index}`, address: SENDER, type: 'mnemonic', ...fields });
    const SIGN_IN = { id: 'sign-in-1' };
    const SIGN_IN_REQUEST = { message: 'app.example wants you to sign in with your Ethereum account', site: 'app.example', webContentsId: 12 };
    let signInAsked;

    // Each kind, for account `index`: a send and an x402 payment sign with
    // the account the core has active (its file's `activeWalletIndex`), a
    // sign-in with the card's.
    const activeIs = (index) => {
      if (mockAccounts.meta && typeof mockAccounts.meta === 'object') mockAccounts.meta = { ...mockAccounts.meta, activeWalletIndex: index };
      else if (mockAccounts.meta === undefined) getActiveWalletIndex.mockReturnValue(index);
    };
    const KINDS = {
      'wallet-send': (index) => {
        activeIs(index);
        return handlers['wallet:confirm-signing']({}, 'wallet-send', null, TX);
      },
      'x402-payment': (index) => {
        activeIs(index);
        return handlers['wallet:confirm-signing'](AUTO, 'x402-payment', null, X402_PAYMENT);
      },
      'sign-in': (index) => handlers['wallet:confirm-signing'](AUTO, 'sign-in', index, SIGN_IN),
    };
    const issued = () => mockApprovals.calls.filter((call) => call.method === 'approval.issue');

    beforeEach(() => {
      guest(42, 'https://api.example/article');
      // The sign-in card's request, once main reads it: only after the
      // core answered for its account.
      signInAsked = jest.spyOn(intercept, 'signInApprovalRequest').mockReturnValue(SIGN_IN_REQUEST);
    });

    // The core's answers signing would refuse, and the ones it can't give
    // now, at account `index`, and what the refusal says.
    const UNREADABLE = "Freedom couldn't read the wallet's accounts right now, so nothing was asked. Try again.";
    test.each([
      [
        'two records at the index',
        3,
        { meta: metaOf([vault(3), vault(3, { address: '0x' + '34'.repeat(20) })]) },
        /Two accounts in your wallet have this account's number/,
      ],
      ['a device account gone', 1000002, { meta: metaOf([vault(0)]) }, /Device account no longer exists/],
      ['a Safe', 3, { meta: metaOf([{ index: 3, type: 'safe', address: SENDER }]) }, /Safe accounts cannot sign directly/],
      ['a path the vault refuses', 3, { meta: metaOf([vault(3, { path: "m/44'/60'/0'/0/x" })]) }, /derivation path can't be used to sign/],
      ["accounts the core can't read (storage)", 3, { fail: 'storage' }, UNREADABLE],
      ['accounts the core set aside', 3, { meta: SET_ASIDE }, UNREADABLE],
    ])('%s: refused for each kind, nothing asked or minted', async (_case, index, core, reason) => {
      Object.assign(mockAccounts, core);
      for (const [kind, confirm] of Object.entries(KINDS)) {
        mockAccounts.asked = [];
        const result = await confirm(index);
        expect({ kind, result }).toEqual({ kind, result: { success: false, error: expect.anything(), code: NOT_CONFIRMED } });
        expect(result.error).toMatch(reason);
        expect(result.error).toMatch(/nothing was asked/i);
        // The core was asked for the account, by its index, and nothing
        // else; a send and a payment first for the active account, which
        // a core that can't read its accounts doesn't give.
        const unreadable = reason === UNREADABLE;
        const asked = kind === 'sign-in' ? [{ index }] : unreadable ? [{}] : [{}, { index }];
        expect(mockAccounts.asked).toEqual(asked);
      }
      expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
      expect(issued()).toEqual([]);
      expect(outstanding()).toBe(0);
      // A sign-in's card isn't even read.
      expect(signInAsked).not.toHaveBeenCalled();
    });

    test('a vault account the lock alone stops goes on to the panel, and its token binds that account', async () => {
      mockAccounts.meta = metaOf([vault(3)]);
      for (const [kind, confirm] of Object.entries(KINDS)) {
        expect(await confirm(3)).toMatchObject({ success: true, token: expect.any(String) });
        expect(mockWalletApprovals.confirm.mock.calls.at(-1)[0]).toMatchObject({ kind, index: 3 });
        expect(issued().at(-1).params).toMatchObject({ kind, account: 3 });
      }
      expect(signInAsked).toHaveBeenCalledWith(CHROME, SIGN_IN, 3);
    });

    // A phone's send has no fee check (the phone picks its fee), and a
    // Ledger's send can be cancelled from the send screen: both from the
    // core's `kind`, whatever main's own list says (here nothing at 3, and
    // a Ledger at 11).
    test("a send's `phone` and `cancellable` come from the core's kind", async () => {
      const send = async (index, record) => {
        mockAccounts.meta = metaOf([record]);
        const result = await KINDS['wallet-send'](index);
        expect(result).toMatchObject({ success: true });
        const [request] = mockWalletApprovals.confirm.mock.calls.at(-1);
        return { cancellable: result.cancellable ?? false, feeChecked: request.feeChecked, phone: issued().at(-1).params.phone ?? false };
      };
      expect(await send(3, { index: 3, type: 'remote', address: SENDER })).toEqual({ cancellable: false, feeChecked: false, phone: true });
      expect(await send(3, { index: 3, type: 'ledger', address: SENDER, path: "44'/60'/0'/0/0" })).toEqual({
        cancellable: true,
        feeChecked: true,
        phone: false,
      });
      expect(await send(3, vault(3))).toEqual({ cancellable: false, feeChecked: true, phone: false });
      expect(await send(11, vault(11))).toEqual({ cancellable: false, feeChecked: true, phone: false });
    });

    describe('an intent replacement', () => {
      const REPLACE = {
        intentId: 'intent-1',
        chainId: 100,
        sender: SENDER,
        nonce: 4,
        to: TX.to,
        value: '0',
        data: '0x',
        gasLimit: '21000',
        gasPrice: '2000000000',
      };
      // The journal's entry for the payment: its sender, and the index it
      // recorded as sending it.
      const held = (walletIndex) => ({ intentId: 'intent-1', state: 'held', chainId: 100, sender: SENDER, nonce: 4, context: { walletIndex } });
      const replace = () => handlers['wallet:confirm-signing']({}, 'intent-replace', null, REPLACE);

      test("one whose journal entry can't be read keeps the journal's error: the core isn't asked, nothing minted", async () => {
        jest.spyOn(walletApprovals, 'readHeldIntent').mockRejectedValue(new Error('the journal is not ready'));
        expect(await replace()).toEqual({
          success: false,
          error: "Freedom couldn't read this payment's record, so nothing was asked. Try again.",
        });
        expect(mockAccounts.asked).toEqual([]);
        expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
        expect(issued()).toEqual([]);
      });

      test('one with no account in the wallet is refused, nothing asked or minted', async () => {
        jest.spyOn(walletApprovals, 'readHeldIntent').mockResolvedValue(held(3));
        // Nobody holds the sender (its device account gone), or only a
        // Safe, which has no key.
        for (const meta of [metaOf([vault(0, { address: '0x' + 'aa'.repeat(20) })]), metaOf([{ index: 3, type: 'safe', address: SENDER }])]) {
          mockAccounts.meta = meta;
          mockAccounts.asked = [];
          expect(await replace()).toEqual({
            success: false,
            error: "This payment's account isn't in your wallet: add it again to replace the payment.",
            code: NOT_CONFIRMED,
          });
          expect(mockAccounts.asked).toEqual([{ address: SENDER, prefer_index: 3 }]);
        }
        expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
        expect(issued()).toEqual([]);
      });

      test("the core is asked by the payment's sender, its recorded index preferred, and the token binds that account", async () => {
        // Two accounts hold the sender: the recorded index decides.
        mockAccounts.meta = metaOf([vault(3), vault(8)]);
        for (const recorded of [3, 8]) {
          jest.spyOn(walletApprovals, 'readHeldIntent').mockResolvedValue(held(recorded));
          mockAccounts.asked = [];
          expect(await replace()).toMatchObject({ success: true, token: expect.any(String) });
          // By the sender first, then the account it names, as signing reads it.
          expect(mockAccounts.asked).toEqual([{ address: SENDER, prefer_index: recorded }, { index: recorded }]);
          expect(mockWalletApprovals.confirm.mock.calls.at(-1)[0]).toMatchObject({ kind: 'intent-replace', index: recorded });
          expect(issued().at(-1).params).toMatchObject({ kind: 'intent-replace', account: recorded });
        }
      });

      // As for the other kinds: refused as not confirmed, saying why and
      // that nothing was asked.
      test.each([
        [
          'two records at the index',
          { meta: metaOf([vault(3), vault(3, { address: '0x' + '34'.repeat(20) })]) },
          /More than one account in your wallet has this address/,
        ],
        ['a path the vault refuses', { meta: metaOf([vault(3, { path: "m/44'/60'/0'/0/x" })]) }, /derivation path can't be used to sign/],
        ["accounts the core can't read (storage)", { fail: 'storage' }, /couldn't read the wallet's accounts right now/],
        ['accounts the core set aside', { meta: SET_ASIDE }, /couldn't read the wallet's accounts right now/],
      ])('%s: refused, nothing asked or minted', async (_case, core, reason) => {
        jest.spyOn(walletApprovals, 'readHeldIntent').mockResolvedValue(held(3));
        Object.assign(mockAccounts, core);
        const result = await replace();
        expect(result).toEqual({ success: false, error: expect.stringMatching(reason), code: NOT_CONFIRMED });
        expect(result.error).toMatch(/nothing was asked/i);
        expect(mockAccounts.asked).toEqual([{ address: SENDER, prefer_index: 3 }]);
        expect(mockWalletApprovals.confirm).not.toHaveBeenCalled();
        expect(issued()).toEqual([]);
      });
    });
  });

  test('wallet:confirm-signing refuses a malformed request', async () => {
    const result = await handlers['wallet:confirm-signing']({}, 'dapp-send', 2, { ...TX, gasLimit: 'x' });
    expect(result).toMatchObject({ success: false });
    expect(result.token).toBeUndefined();
  });
});

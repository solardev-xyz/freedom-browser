const { Wallet, Transaction } = require('ethers');
const mockChainRequest = jest.fn();
const mockGetFeeQuote = jest.fn();
const mockBroadcastRawTransaction = jest.fn();
jest.mock('../networks/chain-data-router', () => ({
  request: (...args) => mockChainRequest(...args),
  getFeeQuote: (...args) => mockGetFeeQuote(...args),
  broadcastRawTransaction: (...args) => mockBroadcastRawTransaction(...args),
  SOURCE_CAPABILITIES: {
    myotis: { unsupported: new Set() },
    colibri: { unsupported: new Set(['eth_getLogs']) },
    quorum: { unsupported: new Set() },
    direct: { unsupported: new Set() },
  },
}));
const {
  estimateGas,
  getGasPrices,
  signAndSendTransaction,
  waitForTransaction,
  getTransactionStatus,
} = require('./transaction-service');
jest.mock('./chains', () => ({
  getTxExplorerUrl: (chainId, hash) => `https://explorer.test/${chainId}/${hash}`,
}));
// A fake Ledger, for the one test that runs the real Ledger backend.
const mockLedgerEth = { getAddress: jest.fn(), signTransaction: jest.fn() };
jest.mock('./ledger/transport', () => ({ withEthApp: (task) => task(mockLedgerEth) }));

// Deterministic test key (not a real wallet)
const TEST_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const testWallet = new Wallet(TEST_PRIVATE_KEY);
// A signer that signs locally with the test key — mirrors what the vault
// signer produces. Ledger signers implement the same interface.
const signer = {
  getAddress: async () => testWallet.address,
  signTransaction: (tx) => testWallet.signTransaction(tx),
};

describe('signAndSendTransaction (signer-based)', () => {
  let broadcastedRaw;
  beforeEach(() => {
    broadcastedRaw = null;
    mockChainRequest.mockReset().mockResolvedValue({ result: '0x5', source: 'direct' });
    mockGetFeeQuote.mockReset();
    mockBroadcastRawTransaction.mockReset().mockImplementation(async (_chainId, raw) => {
      broadcastedRaw = raw;
      return { result: Transaction.from(raw).hash, source: 'direct' };
    });
  });

  it('keeps sensitive domain calldata out of transaction errors and logs', async () => {
    const secret = 'private-registration-preimage-fixture';
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockBroadcastRawTransaction.mockRejectedValue(new Error(secret));
    try {
      await expect(signAndSendTransaction({
        to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '0', gasLimit: '21000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', chainId: 1, redactErrors: true,
      }, signer)).rejects.toThrow('saved operation');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
    } finally { errorLog.mockRestore(); }
  });

  it('distinguishes a local signing refusal from an uncertain broadcast without retaining its cause', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusingSigner = { ...signer, signTransaction: async () => { throw new Error('private-device-error-fixture'); } };
      await expect(signAndSendTransaction({
        to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '0', gasLimit: '21000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', chainId: 1, redactErrors: true,
      }, refusingSigner)).rejects.toMatchObject({ code: 'DOMAIN_NOT_BROADCAST' });
      expect(mockBroadcastRawTransaction).not.toHaveBeenCalled();
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private-device-error-fixture');
    } finally { errorLog.mockRestore(); }
  });

  it('fetches the nonce for the signer address, signs, and broadcasts', async () => {
    const result = await signAndSendTransaction(
      {
        to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        value: '1000',
        gasLimit: '21000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        chainId: 8453,
      },
      signer,
    );

    const parsed = Transaction.from(broadcastedRaw);
    expect(parsed.from).toBe(testWallet.address);
    expect(parsed.nonce).toBe(5);
    expect(parsed.chainId).toBe(8453n);

    expect(result).toMatchObject({
      hash: parsed.hash,
      nonce: 5,
      from: testWallet.address,
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '1000',
      chainId: 8453,
      explorerUrl: `https://explorer.test/8453/${parsed.hash}`,
    });
  });

  it('populates EIP-1559 fees from the network when the caller supplies none', async () => {
    mockGetFeeQuote.mockResolvedValue({
      type: 'eip1559',
      maxFeePerGas: '5000000000',
      maxPriorityFeePerGas: '1000000000',
      source: 'myotis',
    });

    await signAndSendTransaction(
      {
        to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        value: '1000',
        gasLimit: '21000',
        chainId: 8453,
      },
      signer,
    );

    const parsed = Transaction.from(broadcastedRaw);
    expect(parsed.type).toBe(2);
    expect(parsed.maxFeePerGas).toBe(5_000_000_000n);
    expect(parsed.maxPriorityFeePerGas).toBe(1_000_000_000n);
  });

  it('falls back to the legacy gas price when the chain has no EIP-1559 fee data', async () => {
    mockGetFeeQuote.mockResolvedValue({
      type: 'legacy',
      gasPrice: '7000000000',
      source: 'colibri',
    });

    await signAndSendTransaction(
      { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', chainId: 100 },
      signer,
    );

    const parsed = Transaction.from(broadcastedRaw);
    expect(parsed.type).toBe(0);
    expect(parsed.gasPrice).toBe(7_000_000_000n);
  });

  // #749: the router's quote already carries the headroom (a type-2 cap
  // derived from the block's base fee, or a buffered legacy gasPrice on a
  // chain without EIP-1559); resolveFeeParams signs it as quoted.
  it('signs a type-2 quote the router derived from the block base fee', async () => {
    mockGetFeeQuote.mockResolvedValue({
      type: 'eip1559',
      baseFee: '137164402',
      maxPriorityFeePerGas: '50000000',
      maxFeePerGas: '324328804',
      effectiveGasPrice: '187164402',
      source: 'colibri',
    });

    await signAndSendTransaction(
      { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', chainId: 1 },
      signer,
    );

    const parsed = Transaction.from(broadcastedRaw);
    expect(parsed.type).toBe(2);
    expect(parsed.gasPrice).toBeNull();
    expect(parsed.maxFeePerGas).toBe(324_328_804n);
    expect(parsed.maxPriorityFeePerGas).toBe(50_000_000n);
  });

  it('never downgrades an unusable type-2 quote to a legacy gas price', async () => {
    const signTransaction = jest.fn();
    // A type-2 quote whose tip exceeds its cap cannot be signed; the stray
    // gasPrice on it must not be signed instead.
    mockGetFeeQuote.mockResolvedValue({
      type: 'eip1559',
      maxFeePerGas: '100',
      maxPriorityFeePerGas: '1000',
      gasPrice: '137168303',
      source: 'colibri',
    });

    await expect(
      signAndSendTransaction(
        { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', chainId: 1 },
        { ...signer, signTransaction },
      ),
    ).rejects.toThrow('Unable to determine a gas price');
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('refuses to sign when the network reports no usable gas price', async () => {
    const signTransaction = jest.fn();
    mockGetFeeQuote.mockResolvedValue({ type: 'legacy', gasPrice: '0', source: 'direct' });

    await expect(
      signAndSendTransaction(
        { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', chainId: 100 },
        { ...signer, signTransaction },
      ),
    ).rejects.toThrow('Unable to determine a gas price');

    // Critically: the device is never asked to confirm an unbroadcastable tx.
    expect(signTransaction).not.toHaveBeenCalled();
    expect(broadcastedRaw).toBeNull();
  });

  it('maps insufficient-funds broadcast errors to a friendly message', async () => {
    mockChainRequest.mockResolvedValue({ result: '0x0', source: 'direct' });
    mockBroadcastRawTransaction.mockRejectedValue(
      new Error('insufficient funds for gas * price + value')
    );

    await expect(
      signAndSendTransaction(
        { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', gasPrice: '7', chainId: 1 },
        signer,
      ),
    ).rejects.toThrow('Insufficient funds for transaction');
  });

  it.each([
    ['a phone rejection', { code: 'REMOTE_USER_REJECTED', requestDelivered: true, otherAttemptDelivered: false }, 'DOMAIN_NOT_BROADCAST'],
    ['a phone rejection after an earlier attempt reached the phone', { code: 'REMOTE_USER_REJECTED', requestDelivered: true, otherAttemptDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['a wrong-account refusal after an earlier attempt reached the phone', { code: 'REMOTE_WRONG_ACCOUNT', requestDelivered: true, otherAttemptDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['a phone rejection with no attempt record', { code: 'REMOTE_USER_REJECTED', requestDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['no window for the QR', { code: 'REMOTE_NO_UI', requestDelivered: false }, 'DOMAIN_NOT_BROADCAST'],
    ['a timeout before the phone got the request', { code: 'REMOTE_TIMEOUT', requestDelivered: false }, 'DOMAIN_NOT_BROADCAST'],
    ['a cancel before the phone got the request', { code: 'REMOTE_USER_CANCELLED', requestDelivered: false }, 'DOMAIN_NOT_BROADCAST'],
    ['a timeout after the phone got the request', { code: 'REMOTE_TIMEOUT', requestDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['a cancel after the phone got the request', { code: 'REMOTE_USER_CANCELLED', requestDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['a bad phone response', { code: 'REMOTE_BAD_RESPONSE', requestDelivered: true }, 'DOMAIN_BROADCAST_UNKNOWN'],
    ['an uncoded failure', {}, 'DOMAIN_BROADCAST_UNKNOWN'],
  ])('classifies %s from a phone wallet', async (_label, fields, expected) => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const phone = { ...signer, sendTransaction: async () => { throw Object.assign(new Error('phone'), fields); } };
      await expect(signAndSendTransaction({
        to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '0', chainId: 1, redactErrors: true,
      }, phone)).rejects.toMatchObject({ code: expected });
    } finally { errorLog.mockRestore(); }
  });

  describe('signer sendTransaction capability (device broadcasts itself)', () => {
    // Remote (phone) signers cannot produce a raw signed tx: the phone
    // picks the nonce and broadcasts itself. Only intent fields go over.
    const hash = '0x' + 'cd'.repeat(32);
    const params = {
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '1000',
      data: '0xabcdef',
      gasLimit: '21000',
      maxFeePerGas: '2000000000',
      maxPriorityFeePerGas: '1000000000',
      chainId: 8453,
    };
    let getTransaction;
    let broadcastingSigner;

    beforeEach(() => {
      getTransaction = jest.fn(async () => ({ from: testWallet.address }));
      mockChainRequest.mockImplementation(async (_chainId, method, args) => {
        if (method === 'eth_getTransactionByHash') {
          return { result: await getTransaction(...args), source: 'direct' };
        }
        return { result: '0x5', source: 'direct' };
      });
      broadcastingSigner = { ...signer, sendTransaction: jest.fn(async () => hash) };
    });

    it('prefers the capability over sign+broadcast and verifies the tx sender', async () => {
      const result = await signAndSendTransaction(params, broadcastingSigner);

      expect(broadcastingSigner.sendTransaction).toHaveBeenCalledWith({
        to: params.to,
        value: '1000',
        data: '0xabcdef',
        chainId: 8453,
      });
      expect(broadcastedRaw).toBeNull(); // never touched our provider's broadcast path
      expect(getTransaction).toHaveBeenCalledWith(hash);
      expect(mockChainRequest).toHaveBeenCalledWith(8453, 'eth_getTransactionByHash', [hash]);
      expect(mockGetFeeQuote).not.toHaveBeenCalled();
      expect(result).toEqual({
        hash,
        from: testWallet.address,
        to: params.to,
        value: '1000',
        chainId: 8453,
        explorerUrl: `https://explorer.test/8453/${hash}`,
      });
    });

    it('rejects with REMOTE_WRONG_ACCOUNT when the broadcast tx is from someone else', async () => {
      getTransaction.mockResolvedValue({ from: '0x' + '11'.repeat(20) });
      await expect(signAndSendTransaction(params, broadcastingSigner)).rejects.toMatchObject({
        code: 'REMOTE_WRONG_ACCOUNT',
      });
    });

    it('tolerates a tx not yet visible on our RPC (best-effort check)', async () => {
      getTransaction.mockResolvedValue(null);
      await expect(signAndSendTransaction(params, broadcastingSigner)).resolves.toMatchObject({ hash });
    });

    it('tolerates lookup failures (best-effort check)', async () => {
      getTransaction.mockRejectedValue(new Error('rpc down'));
      await expect(signAndSendTransaction(params, broadcastingSigner)).resolves.toMatchObject({ hash });
    });
  });

  it('passes device-backend errors through with their stable code intact', async () => {
    // LEDGER_*/REMOTE_* errors carry user-facing messages and codes the
    // approval UIs rely on; the generic rewrap must not swallow them —
    // e.g. a phone error mentioning "gas" must not become our local
    // gas-estimation message.
    const deviceError = Object.assign(new Error('intrinsic gas too low'), {
      code: 'REMOTE_UNKNOWN',
    });
    const rejectingSigner = {
      ...signer,
      signTransaction: async () => {
        throw deviceError;
      },
    };

    await expect(
      signAndSendTransaction(
        { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', gasPrice: '7', chainId: 1 },
        rejectingSigner,
      ),
    ).rejects.toBe(deviceError);
  });

  it('surfaces signer rejection (e.g. user declined on device) unchanged', async () => {
    const decliningSigner = {
      ...signer,
      signTransaction: async () => {
        throw new Error('User rejected on device');
      },
    };

    await expect(
      signAndSendTransaction(
        { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000', gasPrice: '7', chainId: 1 },
        decliningSigner,
      ),
    ).rejects.toThrow(/User rejected on device/);
  });

  it('broadcasts nothing when a Ledger answers with a signature from another key (#1063)', async () => {
    // The real Ledger backend over a fake device that holds the account's
    // address but answers with another key's signature.
    const { createLedgerBackend } = require('./ledger/signer');
    const otherKey = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    mockLedgerEth.getAddress.mockResolvedValue({ address: testWallet.address });
    mockLedgerEth.signTransaction.mockImplementation(async (_path, rawHex) => {
      const { signature } = Transaction.from(await otherKey.signTransaction(Transaction.from('0x' + rawHex)));
      return { r: signature.r.slice(2), s: signature.s.slice(2), v: signature.yParity.toString(16) };
    });
    const ledgerSigner = createLedgerBackend({ index: 1000000, address: testWallet.address, path: "44'/60'/0'/0/0" });

    await expect(
      signAndSendTransaction(
        {
          to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1', gasLimit: '21000',
          maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', chainId: 1,
        },
        ledgerSigner,
      ),
    ).rejects.toMatchObject({ code: 'LEDGER_BAD_SIGNATURE' });
    expect(mockLedgerEth.signTransaction).toHaveBeenCalledTimes(1);
    expect(mockBroadcastRawTransaction).not.toHaveBeenCalled();
  });
});

describe('getTransactionStatus', () => {
  const HASH = `0x${'aa'.repeat(32)}`;
  const FROM = testWallet.address;

  beforeEach(() => {
    mockChainRequest.mockReset();
  });

  // Each read answers from `source`, unless the caller excluded it: then the
  // next source in [myotis, colibri, quorum, direct] that is left answers.
  function chain(answers, { sourceFor = () => 'direct' } = {}) {
    mockChainRequest.mockImplementation(async (_chainId, method, _params, opts = {}) => {
      const queue = answers[method];
      if (!queue || queue.length === 0) throw new Error(`unexpected ${method}`);
      const excluded = new Set(opts.excludeSources || []);
      const preferred = sourceFor(method);
      const source = excluded.has(preferred)
        ? ['myotis', 'colibri', 'quorum', 'direct'].find((s) => !excluded.has(s))
        : preferred;
      if (!source) throw new Error(`No chain source left for ${method}`);
      const next = queue.shift();
      const result = typeof next === 'function' ? next(source) : next;
      return { result, source };
    });
  }

  test('reports a transaction whose nonce another transaction took as dropped', async () => {
    chain({
      eth_getTransactionReceipt: [null, null],
      eth_getTransactionCount: ['0x1'],
    });

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toEqual({
      status: 'dropped',
      hash: HASH,
      nonce: 0,
    });
    expect(mockChainRequest).toHaveBeenCalledWith(
      1,
      'eth_getTransactionCount',
      [FROM, 'latest'],
      expect.objectContaining({ excludeSources: expect.arrayContaining(['myotis']) })
    );
  });

  test('stays pending while the sender\'s mined nonce has not reached it', async () => {
    chain({
      eth_getTransactionReceipt: [null],
      eth_getTransactionCount: ['0x3'],
    });

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 3 })).resolves.toMatchObject({
      status: 'pending',
    });
  });

  test('is not dropped when it was this transaction that moved the nonce', async () => {
    // Mined between the first receipt lookup and the nonce read.
    chain({
      eth_getTransactionReceipt: [null, { status: '0x1', blockNumber: '0xa', gasUsed: '0x5208' }],
      eth_getTransactionCount: ['0x1'],
    });

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toMatchObject({
      status: 'pending',
    });
  });

  test('a source ahead of the receipt source never decides dropped (Myotis nonce, lagging receipts)', async () => {
    // The chain as each source sees it: Myotis has the block that mined this
    // transaction (nonce 1); quorum, which would answer receipts, does not
    // yet. Routed independently that reads as "nonce taken, no receipt".
    const view = {
      myotis: { count: '0x1', receipt: undefined },
      quorum: { count: '0x0', receipt: null },
    };
    chain(
      {
        eth_getTransactionReceipt: [null, (source) => view[source].receipt],
        eth_getTransactionCount: [(source) => view[source].count],
      },
      { sourceFor: (method) => (method === 'eth_getTransactionCount' ? 'myotis' : 'quorum') }
    );

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toMatchObject({
      status: 'pending',
    });
  });

  // Colibri traps on a receipt for a hash it has never seen instead of
  // answering null (colibri-stateless 3.0.2, mainnet prover). A nonce read it
  // answered would pin the re-check to it, which then always throws.
  test('a dropped transaction is decided on a Colibri chain (Colibri never answers the nonce)', async () => {
    const colibriTrap = (source) => {
      if (source === 'colibri') throw new Error('memory access out of bounds');
      return null;
    };
    chain(
      {
        eth_getTransactionReceipt: [null, colibriTrap],
        eth_getTransactionCount: ['0x1'],
      },
      { sourceFor: () => 'colibri' }
    );

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toMatchObject({
      status: 'dropped',
    });
    const nonceRead = mockChainRequest.mock.calls[1];
    expect(nonceRead[1]).toBe('eth_getTransactionCount');
    expect(nonceRead[3].excludeSources).toEqual(expect.arrayContaining(['myotis', 'colibri']));
    expect(mockChainRequest.mock.calls[2][3].excludeSources).toContain('colibri');
  });

  test('the receipt re-check is pinned to the source that answered the nonce', async () => {
    chain(
      {
        eth_getTransactionReceipt: [null, null],
        eth_getTransactionCount: ['0x1'],
      },
      { sourceFor: () => 'quorum' }
    );

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toMatchObject({
      status: 'dropped',
    });
    const recheck = mockChainRequest.mock.calls[2];
    expect(recheck[1]).toBe('eth_getTransactionReceipt');
    expect(new Set(recheck[3].excludeSources)).toEqual(new Set(['myotis', 'colibri', 'direct']));
  });

  test('a receipt answer from any other source does not decide dropped', async () => {
    // The pinned source is gone from the order; a router answering from
    // elsewhere anyway must not be trusted for a final status.
    mockChainRequest.mockImplementation(async (_chainId, method) => {
      if (method === 'eth_getTransactionCount') return { result: '0x1', source: 'quorum' };
      return { result: null, source: 'direct' };
    });

    await expect(getTransactionStatus(HASH, 1, { from: FROM, nonce: 0 })).resolves.toMatchObject({
      status: 'pending',
    });
  });

  test('without the sent nonce, a missing receipt is only ever pending', async () => {
    chain({ eth_getTransactionReceipt: [null] });

    await expect(getTransactionStatus(HASH, 1)).resolves.toMatchObject({ status: 'pending' });
    expect(mockChainRequest).toHaveBeenCalledTimes(1);
  });

  // R3-M1: Colibri traps (and retires its worker) on a hash it has no
  // receipt for, which is most of what a background sweep polls.
  test('a background sweep reads the receipt without Colibri', async () => {
    chain({ eth_getTransactionReceipt: [null] }, { sourceFor: () => 'colibri' });

    await expect(getTransactionStatus(HASH, 1, { sweep: true })).resolves.toMatchObject({
      status: 'pending',
    });
    expect(mockChainRequest).toHaveBeenCalledWith(
      1, 'eth_getTransactionReceipt', [HASH], { excludeSources: ['colibri'] }
    );
  });

  test('an interactive status read still lets Colibri answer the receipt', async () => {
    chain({ eth_getTransactionReceipt: [null] }, { sourceFor: () => 'colibri' });

    await getTransactionStatus(HASH, 1);
    expect(mockChainRequest).toHaveBeenCalledWith(1, 'eth_getTransactionReceipt', [HASH], undefined);
  });

  // #1066: a Safe's deployed mark is written on a receipt only when a
  // verified source gave it.
  test('a receipt carries whether the router labelled it verified', async () => {
    const receipt = { status: '0x1', blockNumber: '0x10', gasUsed: '0x5208' };
    for (const [answer, verified] of [
      [{ result: receipt, source: 'quorum', verified: true }, true],
      [{ result: receipt, source: 'direct', verified: false }, false],
      [{ result: receipt, source: 'direct' }, false],
      [{ result: { ...receipt, status: '0x0' }, source: 'colibri', verified: true }, true],
    ]) {
      mockChainRequest.mockReset();
      mockChainRequest.mockResolvedValueOnce(answer);
      await expect(getTransactionStatus(HASH, 1)).resolves.toMatchObject({
        status: answer.result.status === '0x1' ? 'confirmed' : 'failed',
        verified,
      });
    }
  });
});

describe('capability-aware transaction routing', () => {
  beforeEach(() => {
    mockChainRequest.mockReset();
    mockGetFeeQuote.mockReset();
    mockBroadcastRawTransaction.mockReset();
  });

  test('uses the configured chain source for gas estimation and fee data', async () => {
    mockChainRequest
      .mockResolvedValueOnce({ result: '0x5208', source: 'myotis' });
    mockGetFeeQuote.mockResolvedValue({
      type: 'eip1559',
      baseFee: '98',
      maxFeePerGas: '100',
      maxPriorityFeePerGas: '2',
      effectiveGasPrice: '100',
      source: 'myotis',
      verified: true,
    });

    await expect(
      estimateGas({ from: testWallet.address, to: testWallet.address, value: '0', chainId: 100 })
    ).resolves.toEqual({ gasLimit: '25200' });
    await expect(getGasPrices(100)).resolves.toMatchObject({
      type: 'eip1559',
      maxFeePerGas: '100',
      maxPriorityFeePerGas: '2',
    });
    expect(mockGetFeeQuote).toHaveBeenCalledWith(100);
  });

  test('signs locally and broadcasts the raw transaction through Myotis', async () => {
    mockChainRequest.mockResolvedValue({ result: '0x0', source: 'myotis' });
    mockBroadcastRawTransaction.mockImplementation(async (_chainId, raw) => ({
      result: Transaction.from(raw).hash,
      source: 'myotis',
    }));

    const result = await signAndSendTransaction(
      {
        to: testWallet.address,
        value: '1',
        gasLimit: '21000',
        maxFeePerGas: '100',
        maxPriorityFeePerGas: '2',
        chainId: 100,
      },
      signer
    );

    expect(mockBroadcastRawTransaction).toHaveBeenCalledWith(
      100,
      expect.stringMatching(/^0x/)
    );
    expect(result).toMatchObject({ chainId: 100, broadcastSource: 'myotis' });
    expect(result.hash).toMatch(/^0x[0-9a-f]{64}$/i);
  });

  test('reports inconsistent fees as a fee error rather than a nonce error', async () => {
    mockChainRequest.mockResolvedValue({ result: '0x11b', source: 'direct' });

    await expect(
      signAndSendTransaction(
        {
          to: testWallet.address,
          value: '1',
          gasLimit: '25200',
          maxFeePerGas: '3727',
          maxPriorityFeePerGas: '1000000000',
          chainId: 100,
        },
        signer
      )
    ).rejects.toThrow('Transaction fee data is invalid. Please refresh and try again.');
    expect(mockBroadcastRawTransaction).not.toHaveBeenCalled();
  });

  test('still maps an actual nonce rejection to the nonce error', async () => {
    mockChainRequest.mockRejectedValue(new Error('nonce too low'));

    await expect(
      signAndSendTransaction(
        {
          to: testWallet.address,
          value: '1',
          gasLimit: '21000',
          gasPrice: '1',
          chainId: 100,
        },
        signer
      )
    ).rejects.toThrow('Transaction nonce error. Please try again.');
  });

  test('surfaces the locally computed hash when a broadcaster returns a mismatch', async () => {
    let localHash;
    mockChainRequest.mockResolvedValue({ result: '0x0', source: 'direct' });
    mockBroadcastRawTransaction.mockImplementation(async (_chainId, raw) => {
      localHash = Transaction.from(raw).hash;
      return { result: `0x${'11'.repeat(32)}`, source: 'direct' };
    });

    let failure;
    try {
      await signAndSendTransaction(
        {
          to: testWallet.address,
          value: '1',
          gasLimit: '21000',
          gasPrice: '1',
          chainId: 100,
        },
        signer
      );
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain(localHash);
  });

  test('keeps polling after a transient confirmation-head failure', async () => {
    jest.useFakeTimers();
    mockChainRequest
      .mockResolvedValueOnce({
        result: { status: '0x1', blockNumber: '0xa', gasUsed: '0x5208' },
        source: 'direct',
      })
      .mockRejectedValueOnce(new Error('temporary head failure'))
      .mockResolvedValueOnce({
        result: { status: '0x1', blockNumber: '0xa', gasUsed: '0x5208' },
        source: 'direct',
      })
      .mockResolvedValueOnce({ result: '0xb', source: 'direct' });

    const pending = waitForTransaction(`0x${'22'.repeat(32)}`, 100, 2);
    await Promise.resolve();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toMatchObject({ status: 'confirmed', blockNumber: 10 });
    jest.useRealTimers();
  });
});

// #1608: an OP-stack chain also charges an L1 data fee and an operator fee
// outside gasLimit x fee, which the sequencer checks against the balance.
describe('estimateGas L1 data fee', () => {
  const { Interface } = require('ethers');
  const ORACLE = '0x420000000000000000000000000000000000000F';
  const oracle = new Interface([
    'function getL1FeeUpperBound(uint256 _unsignedTxSize) view returns (uint256)',
    'function getOperatorFee(uint256 _gasUsed) view returns (uint256)',
  ]);
  const tx = { from: testWallet.address, to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', value: '1' };
  const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
  let oracleCalls;

  beforeEach(() => {
    oracleCalls = [];
    mockChainRequest.mockReset().mockImplementation(async (_chainId, method, params) => {
      if (method === 'eth_estimateGas') return { result: '0x5208' };
      if (method === 'eth_call' && params[0].to === ORACLE && params[1] === 'latest') {
        const call = oracle.parseTransaction({ data: params[0].data });
        oracleCalls.push([call.name, call.args[0]]);
        if (call.name === 'getL1FeeUpperBound') return { result: word(1_000_000) };
        // Grows with the gas limit, like Isthmus's scalar x gas + constant.
        return { result: word(call.args[0] * 2n + 7n) };
      }
      throw new Error(`unexpected ${method}`);
    });
  });

  test('reserves the L1 fee bound with headroom plus the operator fee on Base', async () => {
    const estimate = await estimateGas({ ...tx, chainId: 8453, includeL1Fee: true });
    // 3 x 1,000,000 + (25,200 x 2 + 7)
    expect(estimate).toEqual({ gasLimit: '25200', l1Fee: String(3_000_000 + 50_407) });
    // Sized for the largest field values, so never below the real transaction,
    // and the operator fee for the limit actually sent.
    expect(oracleCalls).toEqual(
      expect.arrayContaining([['getL1FeeUpperBound', 145n], ['getOperatorFee', 25200n]])
    );
  });

  test('is zero on a chain without an L1 data fee, and not read unless asked', async () => {
    expect(await estimateGas({ ...tx, chainId: 100, includeL1Fee: true })).toEqual({ gasLimit: '25200', l1Fee: '0' });
    expect(await estimateGas({ ...tx, chainId: 8453 })).toEqual({ gasLimit: '25200' });
    expect(oracleCalls).toEqual([]);
  });

  test('fails rather than reporting a fee it could not read as free', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockChainRequest.mockImplementation(async (_chainId, method) => {
      if (method === 'eth_estimateGas') return { result: '0x5208' };
      throw new Error('oracle unreachable');
    });
    await expect(estimateGas({ ...tx, chainId: 8453, includeL1Fee: true })).rejects.toThrow('oracle unreachable');
    console.error.mockRestore();
  });
});

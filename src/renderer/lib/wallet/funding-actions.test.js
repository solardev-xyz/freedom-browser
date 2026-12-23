const CHECKSUM_XBZZ_KEY = '100:0xdBF3Ea6F5beE45c02255B2c26a16F300502F68da';
const NORMALIZED_XBZZ_KEY = '100:0xdbf3ea6f5bee45c02255b2c26a16f300502f68da';
const XDAI_TOKEN_KEY = '100:native';

function createWalletState(overrides = {}) {
  return {
    fullAddresses: {
      swarm: '0xF1f61666Be8555e3D39d46C43B12eE829f8A97a1',
    },
    currentBalances: {},
    registeredTokens: {},
    ...overrides,
  };
}

async function loadFundingActions(walletState, { balancesKnown = true, openResult = { opened: true } } = {}) {
  jest.resetModules();

  const openSend = jest.fn(async () => openResult);
  const openReceive = jest.fn();

  jest.doMock('./wallet-state.js', () => ({ walletState }));
  jest.doMock('./send.js', () => ({ openSend }));
  jest.doMock('./receive.js', () => ({ openReceive }));
  const refreshBalances = jest.fn();
  jest.doMock('./balance-display.js', () => ({ balancesKnown: () => balancesKnown, refreshBalances }));

  const mod = await import('./funding-actions.js');
  return { mod, openSend, openReceive, refreshBalances };
}

describe('funding-actions', () => {
  afterEach(() => {
    jest.dontMock('./wallet-state.js');
    jest.dontMock('./send.js');
    jest.dontMock('./receive.js');
    jest.dontMock('./balance-display.js');
  });

  test('normalizes token keys the way the token registry emits them', async () => {
    const walletState = createWalletState();
    const { mod } = await loadFundingActions(walletState);

    expect(mod.normalizeTokenKey(CHECKSUM_XBZZ_KEY)).toBe(NORMALIZED_XBZZ_KEY);
    expect(mod.normalizeTokenKey(XDAI_TOKEN_KEY)).toBe(XDAI_TOKEN_KEY);
  });

  const NODE_WALLET = '0x' + '2'.repeat(40);
  // Freedom's node, running, reporting the vault's own Bee wallet (`ownWallet`, main's read).
  const own = (overrides = {}) => ({ node: { status: 'running', registryMode: 'bundled' }, ownWallet: NODE_WALLET, account: { walletAddress: NODE_WALLET }, ...overrides });

  test("opens xDAI send flow to the vault's own node wallet when the main wallet has xDAI, for Send to check that key again before signing", async () => {
    const walletState = createWalletState({ currentBalances: { [XDAI_TOKEN_KEY]: { formatted: '0.25' } } });
    const { mod, openSend, openReceive } = await loadFundingActions(walletState);
    await expect(mod.topUpXdai(own())).resolves.toEqual({ action: 'send' });
    expect(openSend).toHaveBeenCalledWith({ recipient: NODE_WALLET, chainId: 100, tokenKey: XDAI_TOKEN_KEY, tokenSymbol: 'xDAI', ownKey: true });
    expect(openReceive).not.toHaveBeenCalled();
  });

  // #1599: no balances read yet is not no xDAI; a Send that didn't open says why.
  test("while the wallet's balances are still loading, nothing opens: not Receive for a funded wallet", async () => {
    const walletState = createWalletState({ currentBalances: {} });
    const { mod, openReceive, openSend, refreshBalances } = await loadFundingActions(walletState, { balancesKnown: false });
    await expect(mod.topUpXdai(own())).resolves.toEqual({ error: "Your wallet's balances are still loading. Try again in a moment." });
    expect(openReceive).not.toHaveBeenCalled();
    expect(openSend).not.toHaveBeenCalled();
    // A read starts, so trying again finds them (Codex's second review).
    expect(refreshBalances).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['failed', { opened: false, failed: true, reason: "Couldn't check whether this Safe has a transaction waiting for signatures. Try again." }, true],
    ['superseded', { opened: false, superseded: true, reason: 'Another screen opened meanwhile.' }, false],
    ['board', { opened: false, board: true, reason: 'This Safe already has a transaction waiting for signatures.' }, false],
  ])('a Send open that ended %s: its reason only when there is something to say', async (_label, openResult, says) => {
    const walletState = createWalletState({ currentBalances: { [XDAI_TOKEN_KEY]: { formatted: '0.25' } } });
    const { mod } = await loadFundingActions(walletState, { openResult });
    await expect(mod.topUpXdai(own())).resolves.toEqual(says ? { error: openResult.reason } : { action: 'send' });
  });

  test('opens receive flow for xDAI top-up when the main wallet has no xDAI', async () => {
    const walletState = createWalletState({ currentBalances: {} });
    const { mod, openReceive, openSend } = await loadFundingActions(walletState);
    await expect(mod.topUpXdai(own())).resolves.toEqual({ action: 'receive' });
    expect(openReceive).toHaveBeenCalledTimes(1);
    expect(openSend).not.toHaveBeenCalled();
  });

  test("nothing opens unless the node's wallet is the vault's own key, on Freedom's node, running (#1571)", async () => {
    const walletState = createWalletState({ currentBalances: { [XDAI_TOKEN_KEY]: { formatted: '0.25' } } });
    const { mod, openSend, openReceive } = await loadFundingActions(walletState);
    const cases = [
      // Two identities: the node runs on a temporary one, before the vault's is put in.
      own({ account: { walletAddress: '0x' + '3'.repeat(40) } }),
      // The vault's key not read (locked), or the node's wallet not read.
      own({ ownWallet: null }),
      own({ account: null }),
      // Freedom's node stopping, stopped or starting, and other nodes.
      ...['stopping', 'stopped', 'starting'].map((status) => own({ node: { status, registryMode: 'bundled' } })),
      ...['external', 'reused', 'disabled', 'none', undefined].map((registryMode) => own({ node: { status: 'running', registryMode } })),
      null,
    ];
    for (const state of cases) {
      expect(mod.ownNodeWallet(state)).toBeNull();
      await expect(mod.topUpXdai(state)).resolves.toEqual({ error: "Freedom is still setting up this node's wallet." });
    }
    expect(openSend).not.toHaveBeenCalled();
    expect(openReceive).not.toHaveBeenCalled();
  });

  test('looks a token up by its normalized key, then as given, and scans for nothing else (#104)', async () => {
    const walletState = createWalletState();
    const { mod } = await loadFundingActions(walletState);

    expect(
      mod.hasPositiveTokenBalance(
        { [NORMALIZED_XBZZ_KEY]: { formatted: '0.1' } },
        CHECKSUM_XBZZ_KEY
      )
    ).toBe(true);
    expect(
      mod.getTokenMapEntry({ [CHECKSUM_XBZZ_KEY]: { formatted: '0.1' } }, CHECKSUM_XBZZ_KEY)
    ).toEqual({
      formatted: '0.1',
    });
    // The balance cache no longer hands out checksum-cased keys, so the
    // old case-insensitive scan over every entry is gone.
    expect(
      mod.getTokenMapEntry({ [CHECKSUM_XBZZ_KEY]: { formatted: '0.1' } }, NORMALIZED_XBZZ_KEY)
    ).toBeNull();
  });

  test('returns a present falsy entry instead of trying the key as given', async () => {
    const walletState = createWalletState();
    const { mod } = await loadFundingActions(walletState);

    expect(mod.getTokenMapEntry({
      [NORMALIZED_XBZZ_KEY]: false,
      [CHECKSUM_XBZZ_KEY]: { symbol: 'legacy' },
    }, NORMALIZED_XBZZ_KEY)).toBe(false);
  });
});

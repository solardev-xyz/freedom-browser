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

async function loadFundingActions(walletState) {
  jest.resetModules();

  const openSend = jest.fn();
  const openReceive = jest.fn();

  jest.doMock('./wallet-state.js', () => ({ walletState }));
  jest.doMock('./send.js', () => ({ openSend }));
  jest.doMock('./receive.js', () => ({ openReceive }));

  const mod = await import('./funding-actions.js');
  return { mod, openSend, openReceive };
}

describe('funding-actions', () => {
  afterEach(() => {
    jest.dontMock('./wallet-state.js');
    jest.dontMock('./send.js');
    jest.dontMock('./receive.js');
  });

  test('normalizes token keys the way the token registry emits them', async () => {
    const walletState = createWalletState();
    const { mod } = await loadFundingActions(walletState);

    expect(mod.normalizeTokenKey(CHECKSUM_XBZZ_KEY)).toBe(NORMALIZED_XBZZ_KEY);
    expect(mod.normalizeTokenKey(XDAI_TOKEN_KEY)).toBe(XDAI_TOKEN_KEY);
  });

  const NODE_WALLET = '0x' + '2'.repeat(40);
  const bundled = (account = { walletAddress: NODE_WALLET }) => ({ node: { status: 'running', registryMode: 'bundled' }, account });

  test('opens xDAI send flow to the wallet of the node Freedom runs when the main wallet has xDAI', async () => {
    const walletState = createWalletState({
      currentBalances: {
        [XDAI_TOKEN_KEY]: { formatted: '0.25' },
      },
    });
    const { mod, openSend, openReceive } = await loadFundingActions(walletState);

    expect(mod.topUpXdai(bundled())).toEqual({ action: 'send' });
    expect(openSend).toHaveBeenCalledWith({
      recipient: NODE_WALLET,
      chainId: 100,
      tokenKey: XDAI_TOKEN_KEY,
      tokenSymbol: 'xDAI',
    });
    expect(openReceive).not.toHaveBeenCalled();
    // With no read of the node's wallet yet: Freedom's node key, which that node uses.
    openSend.mockClear();
    expect(mod.topUpXdai(bundled(null))).toEqual({ action: 'send' });
    expect(openSend).toHaveBeenCalledWith(expect.objectContaining({ recipient: walletState.fullAddresses.swarm }));
    // A guard given goes to the Send, for the recipient it filled in.
    openSend.mockClear();
    const stillOwnNode = jest.fn(async () => null);
    mod.topUpXdai(bundled(), { stillOwnNode });
    await openSend.mock.calls[0][0].guard();
    expect(stillOwnNode).toHaveBeenCalledWith(NODE_WALLET);
  });

  test('opens receive flow for xDAI top-up when the main wallet has no xDAI', async () => {
    const walletState = createWalletState({ currentBalances: {} });
    const { mod, openReceive, openSend } = await loadFundingActions(walletState);

    expect(mod.topUpXdai(bundled())).toEqual({ action: 'receive' });
    expect(openReceive).toHaveBeenCalledTimes(1);
    expect(openSend).not.toHaveBeenCalled();
  });

  test('a node Freedom does not run is never topped up: no Send or Receive, its own wallet read or not (#1571)', async () => {
    const walletState = createWalletState({ currentBalances: { [XDAI_TOKEN_KEY]: { formatted: '0.25' } } });
    const { mod, openSend, openReceive } = await loadFundingActions(walletState);
    // Freedom's own node stopping, stopped or starting: not either (round 14).
    for (const status of ['stopping', 'stopped', 'starting']) {
      expect(mod.ownNodeWallet({ node: { status, registryMode: 'bundled' }, account: { walletAddress: NODE_WALLET } })).toBeNull();
    }
    for (const registryMode of ['external', 'reused', 'disabled', 'none', undefined]) {
      for (const account of [{ walletAddress: NODE_WALLET }, null]) {
        const state = { node: { status: 'running', registryMode }, account };
        expect(mod.ownNodeWallet(state)).toBeNull();
        expect(mod.topUpXdai(state)).toEqual({ error: expect.any(String) });
      }
    }
    expect(mod.topUpXdai(null)).toEqual({ error: expect.any(String) });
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

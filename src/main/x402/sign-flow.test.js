jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockLoadURL = jest.fn().mockResolvedValue();
const mockGuest = { loadURL: mockLoadURL };
const { userPageCustodyVersion, setAgentPageCustody } = require('../wallet/agent-tab-custody');
jest.mock('electron', () => ({
  webContents: {
    fromId: jest.fn(() => mockGuest),
  },
}));

const mockClient = {
  address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  createPaymentPayload: jest.fn(),
};
// The fake signer signs whatever accept it is handed, as the real `exact`
// scheme does: an authorization without `value`/`to` gets them from the
// requested accept. A test that needs a mismatching signature sets them.
function signLikeTheScheme(payload, requirements) {
  const accept = requirements?.accepts?.[0];
  const auth = payload?.payload?.authorization;
  if (!accept || !auth || 'value' in auth) return payload;
  return {
    ...payload,
    payload: { ...payload.payload, authorization: { ...auth, value: accept.amount, to: accept.payTo } },
  };
}
const mockSigningClient = {
  get address() { return mockClient.address; },
  createPaymentPayload: async (requirements) =>
    signLikeTheScheme(await mockClient.createPaymentPayload(requirements), requirements),
};
const mockCreateClient = jest.fn(async () => mockSigningClient);
jest.mock('./client', () => ({
  createX402Client: (idx) => mockCreateClient(idx),
}));

jest.mock('../identity-manager', () => ({
  getActiveWalletIndex: () => 0,
}));

// Real intercept module: setPendingPayment stashes into the real Map,
// which the test reads back via getPendingPayment-equivalent lookup.
jest.mock('../webrequest-dispatcher', () => ({
  registerWebRequestHandler: jest.fn(),
}));
jest.mock('../payment-history', () => ({
  append: jest.fn(),
  KINDS: { X402: 'x402' },
  STATUSES: { SETTLED: 'settled', NO_RECEIPT: 'no-receipt', FAILED: 'failed' },
}));
jest.mock('./permissions', () => ({
  grant: jest.fn(),
  getPermission: jest.fn(),
  tryConsume: jest.fn(() => true),
}));
const mockGetToken = jest.fn();
jest.mock('../token-registry', () => ({
  getToken: (key) => mockGetToken(key),
  getTokenKey: (chainId, address) => `${chainId}:${address.toLowerCase()}`,
}));

const intercept = require('./intercept');
const permissions = require('./permissions');
const { signAndQueueRetry } = require('./sign-flow');

// Lowercase canonical — matches what `tupleFromAccept` emits.
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const GNOSIS_USDCE = '0x2a22f9c3b484c3629090feed35f17ff8f88f76f0';

const baseAccept = {
  scheme: 'exact', network: 'eip155:8453', amount: '10000',
  asset: BASE_USDC, payTo: '0xBaseBaseBaseBaseBaseBaseBaseBaseBaseBase',
};
const gnosisAccept = {
  scheme: 'exact', network: 'eip155:100', amount: '20000',
  asset: GNOSIS_USDCE, payTo: '0xGnosisGnosisGnosisGnosisGnosisGnosisGnos',
};

function requirementsWith(...accepts) {
  return { x402Version: 2, resource: { url: 'https://api.example/article' }, accepts };
}

beforeEach(() => {
  intercept.clearAllPendingPayments();
  intercept.clearAllDetectedPayments();
  intercept.clearAllAwaitingResponse();
  setAgentPageCustody(mockGuest, false);
  mockClient.createPaymentPayload.mockReset().mockResolvedValue({
    x402Version: 2,
    payload: { authorization: {}, signature: '0xsig' },
  });
  mockCreateClient.mockClear();
  mockLoadURL.mockClear();
  permissions.grant.mockClear();
  permissions.tryConsume.mockClear().mockReturnValue(true);
  // A roomy active cap, so automatic payments are covered unless a test
  // says otherwise.
  permissions.getPermission.mockReset().mockReturnValue({
    capAmount: '1000000000', spentAmount: '0', expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  mockGetToken.mockReset().mockReturnValue({ symbol: 'USDC', decimals: 6 });
});

// Inspect the pending-payment slot the way the injector does, to
// verify what would actually ride on the next request to a given URL.
function consumePending(webContentsId, url) {
  const result = intercept.injectPaymentSignatureHandler({
    webContentsId, url, requestHeaders: {},
  });
  return result;
}

describe('signAndQueueRetry — selectedAccept resolution', () => {
  test('opts.selectedAccept WINS over detection.selectedAccept and accepts[0]', async () => {
    await signAndQueueRetry(7, {
      detection: {
        url: 'https://api.example/article',
        requirements: requirementsWith(baseAccept, gnosisAccept),
        resourceType: 'xhr',
        selectedAccept: gnosisAccept,  // would otherwise win
      },
      selectedAccept: baseAccept,
    });

    // The SDK was called with a single-entry accepts[] — the explicit opts.
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(expect.objectContaining({
      accepts: [baseAccept],
    }));
    // And the receipt context records the explicit opts' chainId + asset.
    const injected = consumePending(7, 'https://api.example/article');
    expect(injected?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });

  test('detection.selectedAccept WINS over accepts[0] when opts.selectedAccept is omitted', async () => {
    await signAndQueueRetry(7, {
      detection: {
        url: 'https://api.example/article',
        requirements: requirementsWith(baseAccept, gnosisAccept),
        resourceType: 'xhr',
        selectedAccept: gnosisAccept,
      },
    });

    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(expect.objectContaining({
      accepts: [gnosisAccept],
    }));
  });

  test('falls back to accepts[0] when neither opts nor detection carry a selection', async () => {
    await signAndQueueRetry(7, {
      detection: {
        url: 'https://api.example/article',
        requirements: requirementsWith(baseAccept, gnosisAccept),
        resourceType: 'xhr',
      },
    });

    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(expect.objectContaining({
      accepts: [baseAccept],
    }));
  });

  test('throws "No accepts[] entry to sign" when every resolution source is empty', async () => {
    await expect(signAndQueueRetry(7, {
      detection: {
        url: 'https://api.example/article',
        requirements: { x402Version: 2, accepts: [] },
        resourceType: 'xhr',
      },
    })).rejects.toThrow(/No accepts\[\] entry to sign/);
  });

  test('normalizes dweb ENS origins before cap accounting and banner refresh', async () => {
    await signAndQueueRetry(7, {
      detection: {
        custodyVersion: userPageCustodyVersion(7),
        url: 'bzz://Paywall.eth/segment',
        requirements: requirementsWith(baseAccept),
        resourceType: 'xhr',
      },
      authorizedBy: 'cap',
    });

    consumePending(7, 'bzz://Paywall.eth/segment');

    expect(permissions.tryConsume).toHaveBeenCalledWith(
      'paywall.eth',
      8453,
      BASE_USDC,
      '10000'
    );
  });
});

// #1590: with the library's spend controls off, main is the limit on what
// gets signed, whatever the renderer sends.
describe('signAndQueueRetry — Freedom spending checks', () => {
  const url = 'https://api.example/article';
  const detectionOf = (accept, extra = {}) => ({
    url,
    requirements: requirementsWith(accept),
    resourceType: 'xhr',
    ...extra,
  });
  const expectNothingSigned = () => {
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
    expect(consumePending(7, url)).toBeNull();
  };

  test('a manual payment above 1 USDC is signed and queued', async () => {
    await signAndQueueRetry(7, {
      detection: detectionOf({ ...baseAccept, amount: '5000000' }),
      authorizedBy: 'manual',
    });
    expect(consumePending(7, url)?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });

  test('an asset outside the wallet token list is refused before signing', async () => {
    mockGetToken.mockReturnValue(null);
    await expect(signAndQueueRetry(7, { detection: detectionOf(baseAccept) }))
      .rejects.toThrow(/does not recognise/);
    expect(mockGetToken).toHaveBeenCalledWith(`8453:${BASE_USDC}`);
    expectNothingSigned();
  });

  test('a non-EIP-155 payment is refused before signing', async () => {
    await expect(signAndQueueRetry(7, {
      detection: detectionOf({ ...baseAccept, network: 'base' }),
    })).rejects.toThrow(/unsupported payment network/);
    expectNothingSigned();
  });

  test('an automatic payment the cap no longer covers is refused before signing', async () => {
    permissions.getPermission.mockReturnValue({
      capAmount: '15000', spentAmount: '10000', expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    await expect(signAndQueueRetry(7, {
      detection: detectionOf(baseAccept, { custodyVersion: userPageCustodyVersion(7) }),
      authorizedBy: 'cap',
    })).rejects.toMatchObject({ code: 'X402_CAP_NOT_COVERING' });
    expect(permissions.getPermission).toHaveBeenCalledWith('https://api.example', 8453, BASE_USDC);
    expectNothingSigned();
  });

  test('an automatic payment with no cap at all is refused before signing', async () => {
    permissions.getPermission.mockReturnValue(null);
    await expect(signAndQueueRetry(7, {
      detection: detectionOf(baseAccept, { custodyVersion: userPageCustodyVersion(7) }),
      authorizedBy: 'cap',
    })).rejects.toMatchObject({ code: 'X402_CAP_NOT_COVERING' });
    expectNothingSigned();
  });

  test.each([
    ['a different amount', { value: '10001', to: baseAccept.payTo }],
    ['a different recipient', { value: '10000', to: '0x000000000000000000000000000000000000dEaD' }],
    ['no authorization at all', null],
  ])('a signature for %s is not dispatched', async (_label, authorization) => {
    mockClient.createPaymentPayload.mockResolvedValue({
      x402Version: 2,
      payload: authorization ? { authorization, signature: '0xsig' } : { signature: '0xsig' },
    });
    await expect(signAndQueueRetry(7, { detection: detectionOf(baseAccept) }))
      .rejects.toThrow(/does not match the approved one/);
    expect(consumePending(7, url)).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  const permit2Payload = (permitted, extra = {}) => ({
    x402Version: 2,
    payload: {
      permit2Authorization: { permitted, witness: { to: baseAccept.payTo.toLowerCase() } },
      signature: '0xsig',
    },
    ...extra,
  });

  test('a Permit2 signature for the approved token, amount and recipient is accepted', async () => {
    mockClient.createPaymentPayload.mockResolvedValue(
      permit2Payload({ token: BASE_USDC.toUpperCase().replace('0X', '0x'), amount: '10000' })
    );
    await signAndQueueRetry(7, { detection: detectionOf(baseAccept) });
    expect(consumePending(7, url)?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });

  test.each([
    ['a different token', { token: '0x000000000000000000000000000000000000dEaD', amount: '10000' }],
    ['no token', { amount: '10000' }],
  ])('a Permit2 signature for %s is not dispatched', async (_label, permitted) => {
    mockClient.createPaymentPayload.mockResolvedValue(permit2Payload(permitted));
    await expect(signAndQueueRetry(7, { detection: detectionOf(baseAccept) }))
      .rejects.toThrow(/does not match the approved one/);
    expect(consumePending(7, url)).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  // The library writes its own signed material into `extensions` for the
  // gas sponsoring extensions (an approve(Permit2, maxUint256) transaction
  // for erc20ApprovalGasSponsoring). Only an echo of what the server
  // declared may go out.
  const declared = {
    erc20ApprovalGasSponsoring: { info: { description: 'sponsored', version: '1' }, schema: {} },
    bazaar: { info: { category: 'news' } },
  };
  const detectionDeclaring = (extensions) => ({
    url,
    requirements: { ...requirementsWith(baseAccept), extensions },
    resourceType: 'xhr',
  });
  const permitted = { token: BASE_USDC, amount: '10000' };

  test('echoed server-declared extensions are accepted', async () => {
    mockClient.createPaymentPayload.mockResolvedValue(
      permit2Payload(permitted, {
        // Same content, different key order: the comparison is structural.
        extensions: { bazaar: declared.bazaar, erc20ApprovalGasSponsoring: declared.erc20ApprovalGasSponsoring },
      })
    );
    await signAndQueueRetry(7, { detection: detectionDeclaring(declared) });
    expect(consumePending(7, url)?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });

  test.each([
    [
      'a client-signed approval transaction',
      {
        ...declared,
        erc20ApprovalGasSponsoring: {
          ...declared.erc20ApprovalGasSponsoring,
          info: { ...declared.erc20ApprovalGasSponsoring.info, signedTransaction: '0x02f8' },
        },
      },
      declared,
    ],
    [
      'an extension the server never declared',
      { eip2612GasSponsoring: { info: { signature: '0xsig' } } },
      undefined,
    ],
  ])('a payload carrying %s is not dispatched', async (_label, extensions, serverDeclared) => {
    mockClient.createPaymentPayload.mockResolvedValue(permit2Payload(permitted, { extensions }));
    await expect(signAndQueueRetry(7, { detection: detectionDeclaring(serverDeclared) }))
      .rejects.toThrow(/does not match the approved one/);
    expect(consumePending(7, url)).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });
});

// #1589: the grant from the approval card is checked in main before
// anything is signed. A cap the user could not have typed for this charge
// stops the payment with a message instead of being dropped after it.
describe('signAndQueueRetry — auto-pay grant', () => {
  const detection = () => ({
    url: 'https://api.example/article',
    requirements: requirementsWith(baseAccept),
    resourceType: 'xhr',
  });
  const DAY = 24 * 60 * 60;

  test('stores a cap below one token exactly as given', async () => {
    await signAndQueueRetry(7, {
      detection: detection(),
      grant: { capAmount: '20000', windowSeconds: DAY },
    });
    expect(permissions.grant).toHaveBeenCalledWith(
      'https://api.example', 8453, BASE_USDC, '20000', DAY
    );
  });

  test.each([
    [{ capAmount: '0', windowSeconds: DAY }, /more than 0/],
    [{ capAmount: '0.02', windowSeconds: DAY }, /more than 0/],
    [{ capAmount: 20000, windowSeconds: DAY }, /more than 0/],
    [{ capAmount: '9999', windowSeconds: DAY }, /cover this payment/],
    [{ capAmount: '20000', windowSeconds: 0 }, /window/],
  ])('refuses grant %p before signing', async (grant, message) => {
    await expect(signAndQueueRetry(7, { detection: detection(), grant }))
      .rejects.toThrow(message);
    expect(mockCreateClient).not.toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
    expect(permissions.grant).not.toHaveBeenCalled();
    expect(consumePending(7, 'https://api.example/article')).toBeNull();
  });
});

// The SDK stamps validBefore before it asks the signer to sign, so a slow
// on-device confirmation can outlive the authorization. Anything the
// facilitator would refuse (`validBefore < now + 6`) must not be dispatched.
describe('signAndQueueRetry — authorization freshness', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  function payloadValidUntil(validBefore) {
    return {
      x402Version: 2,
      payload: { authorization: { validBefore: String(validBefore) }, signature: '0xsig' },
    };
  }

  function detection() {
    return {
      url: 'https://api.example/article',
      requirements: requirementsWith(baseAccept),
      resourceType: 'mainFrame',
    };
  }

  test('rejects — and stashes nothing — when the device confirmation outlived validBefore', async () => {
    mockClient.createPaymentPayload.mockResolvedValue(payloadValidUntil(nowSeconds() - 5));

    await expect(signAndQueueRetry(7, { detection: detection() }))
      .rejects.toThrow(/expired while it was being confirmed/i);

    // No signature armed for the injector, no re-navigation: the doomed
    // retry that would trip the loop guard never goes out.
    expect(consumePending(7, 'https://api.example/article')).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  test('rejects inside the facilitator skew window even though validBefore is future', async () => {
    mockClient.createPaymentPayload.mockResolvedValue(payloadValidUntil(nowSeconds() + 2));

    await expect(signAndQueueRetry(7, { detection: detection() }))
      .rejects.toThrow(/expired while it was being confirmed/i);
  });

  test('keeps the detection so the user can retry from the same card', async () => {
    // Seed through the real detector — there is no public setter for the
    // detected-payments map, and this is the entry point production uses.
    const requirements = {
      x402Version: 2,
      resource: { url: 'https://api.example/article' },
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        asset: BASE_USDC,
        payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      }],
    };
    intercept.detectPaymentRequiredHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: {
        'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirements)).toString('base64')],
      },
    });
    expect(intercept.getDetectedPayment(7)).toBeTruthy();

    mockClient.createPaymentPayload.mockResolvedValue(payloadValidUntil(nowSeconds() - 1));

    await expect(signAndQueueRetry(7)).rejects.toThrow(/expired while it was being confirmed/i);

    expect(intercept.getDetectedPayment(7)).toBeTruthy();
  });

  test('dispatches normally when the authorization still has runway', async () => {
    mockClient.createPaymentPayload.mockResolvedValue(payloadValidUntil(nowSeconds() + 60));

    await signAndQueueRetry(7, { detection: detection() });

    expect(consumePending(7, 'https://api.example/article')?.requestHeaders['PAYMENT-SIGNATURE'])
      .toBeDefined();
    expect(mockLoadURL).toHaveBeenCalledWith('https://api.example/article');
  });
});

describe('automatic payment custody binding', () => {
  const detection = () => ({
    url: 'https://api.example/article',
    requirements: requirementsWith(baseAccept),
    resourceType: 'xhr',
    custodyVersion: userPageCustodyVersion(7),
  });
  test('an automatic payment cannot start from Agent custody', async () => {
    const snapshot = detection();
    setAgentPageCustody(mockGuest, true);
    await expect(
      signAndQueueRetry(7, { detection: snapshot, authorizedBy: 'cap' })
    ).rejects.toMatchObject({ code: 'X402_CUSTODY_CHANGED' });
    expect(mockCreateClient).not.toHaveBeenCalled();
    expect(permissions.tryConsume).not.toHaveBeenCalled();
  });
  test('a user-to-Agent-to-user transition invalidates the original automatic consent', async () => {
    const snapshot = detection();
    setAgentPageCustody(mockGuest, true);
    setAgentPageCustody(mockGuest, false);
    await expect(
      signAndQueueRetry(7, { detection: snapshot, authorizedBy: 'cap' })
    ).rejects.toMatchObject({ code: 'X402_CUSTODY_CHANGED' });
    expect(mockCreateClient).not.toHaveBeenCalled();
  });
  test('custody changes during signer construction stop before payload signing', async () => {
    const snapshot = detection();
    mockCreateClient.mockImplementationOnce(async () => {
      setAgentPageCustody(mockGuest, true);
      return mockClient;
    });
    await expect(
      signAndQueueRetry(7, { detection: snapshot, authorizedBy: 'cap' })
    ).rejects.toMatchObject({ code: 'X402_CUSTODY_CHANGED' });
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });
  test('custody changes during device confirmation prevent dispatch or cap consumption', async () => {
    const snapshot = detection();
    mockClient.createPaymentPayload.mockImplementationOnce(async () => {
      setAgentPageCustody(mockGuest, true);
      return { payload: { signature: 'fixture' } };
    });
    await expect(
      signAndQueueRetry(7, { detection: snapshot, authorizedBy: 'cap' })
    ).rejects.toMatchObject({ code: 'X402_CUSTODY_CHANGED' });
    expect(consumePending(7, snapshot.url)).toBeNull();
    expect(permissions.tryConsume).not.toHaveBeenCalled();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });
  test('a queued automatic signature is withheld before charging if custody changes', async () => {
    const snapshot = detection();
    await signAndQueueRetry(7, { detection: snapshot, authorizedBy: 'cap' });
    setAgentPageCustody(mockGuest, true);
    expect(consumePending(7, snapshot.url)).toBeNull();
    expect(permissions.tryConsume).not.toHaveBeenCalled();
  });
});

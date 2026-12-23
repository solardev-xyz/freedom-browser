// signAndQueueRetry with the real x402 client and schemes (only the vault
// key, Electron and the stores are stand-ins). sign-flow.test.js uses a fake
// client; this pins that the post-sign check accepts what @x402/evm really
// signs, for both `exact` payload shapes, so a library shape change cannot
// silently refuse every payment while the fake-client tests stay green.

const { Wallet } = require('ethers');

// Anvil/Hardhat-default test key: well-known, never funded on mainnet.
const TEST_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('electron', () => ({
  webContents: { fromId: jest.fn(() => ({ loadURL: jest.fn().mockResolvedValue() })) },
}));
jest.mock('../identity-manager', () => ({
  loadIdentityModule: jest.fn(async () => ({
    isUnlocked: () => true,
    exportPrivateKey: () => TEST_PRIVATE_KEY,
  })),
  getWalletRecord: jest.fn(() => null),
  getActiveWalletIndex: () => 0,
  isHardwareWalletIndex: () => false,
  hasVaultKey: () => true,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger' },
}));
jest.mock('../vault-timer', () => ({ resetVaultAutoLockTimer: jest.fn() }));
jest.mock('../webrequest-dispatcher', () => ({ registerWebRequestHandler: jest.fn() }));
jest.mock('../payment-history', () => ({
  append: jest.fn(),
  KINDS: { X402: 'x402' },
  STATUSES: { SETTLED: 'settled', NO_RECEIPT: 'no-receipt', FAILED: 'failed' },
}));
jest.mock('./permissions', () => ({
  grant: jest.fn(),
  getPermission: jest.fn(() => null),
  tryConsume: jest.fn(() => true),
}));
jest.mock('../token-registry', () => ({
  getToken: jest.fn(() => ({ symbol: 'USDC', decimals: 6 })),
  getTokenKey: (chainId, address) => `${chainId}:${address.toLowerCase()}`,
}));

const intercept = require('./intercept');
const { signAndQueueRetry } = require('./sign-flow');

const URL_PAID = 'https://api.example/article';

function decodeQueuedPayload() {
  const injected = intercept.injectPaymentSignatureHandler({
    webContentsId: 7,
    url: URL_PAID,
    requestHeaders: {},
  });
  const header = injected?.requestHeaders['PAYMENT-SIGNATURE'];
  return header ? JSON.parse(Buffer.from(header, 'base64').toString('utf-8')) : null;
}

function requirementsFor(extra) {
  return {
    x402Version: 2,
    resource: { url: URL_PAID },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '5000000', // 5 USDC: above the library's old $1 default
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        maxTimeoutSeconds: 60,
        extra,
      },
    ],
  };
}

beforeEach(() => {
  intercept.clearAllPendingPayments();
  intercept.clearAllDetectedPayments();
});

test.each([
  ['EIP-3009', 'authorization', { name: 'USD Coin', version: '2' }],
  [
    'Permit2',
    'permit2Authorization',
    { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' },
  ],
])(
  'a real %s signature passes the approved-payment check and is queued',
  async (_shape, key, extra) => {
    await signAndQueueRetry(7, {
      detection: { url: URL_PAID, requirements: requirementsFor(extra), resourceType: 'xhr' },
      authorizedBy: 'manual',
    });

    const payload = decodeQueuedPayload();
    expect(payload).not.toBeNull();
    expect(Object.keys(payload.payload)).toEqual(expect.arrayContaining([key, 'signature']));
    expect(payload.payload[key].from).toBe(new Wallet(TEST_PRIVATE_KEY).address);
  }
);

// A 402 that declares the gas sponsoring extensions still pays: with no
// `readContract` on Freedom's signer the library signs no approval or
// permit, so `extensions` is only the server's echo and passes the
// post-sign check. If a future signer gains those capabilities, the
// library's own signed additions make the check refuse the payload.
test('a real Permit2 payment against a 402 declaring gas sponsoring is queued with only the echo', async () => {
  const extensions = {
    eip2612GasSponsoring: { info: { description: 'sponsored', version: '1' }, schema: {} },
    erc20ApprovalGasSponsoring: { info: { description: 'sponsored', version: '1' }, schema: {} },
  };
  const requirements = {
    ...requirementsFor({ name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' }),
    extensions,
  };
  // The library says it is skipping the sponsored approval: that is the
  // behaviour this test pins, so expect the warning instead of printing it.
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await signAndQueueRetry(7, {
    detection: { url: URL_PAID, requirements, resourceType: 'xhr' },
    authorizedBy: 'manual',
  });

  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/gas sponsoring is advertised/));
  warn.mockRestore();

  const payload = decodeQueuedPayload();
  expect(payload).not.toBeNull();
  expect(payload.extensions).toEqual(extensions);
  expect(payload.payload.permit2Authorization.permitted.token.toLowerCase()).toBe(
    requirements.accepts[0].asset.toLowerCase()
  );
});

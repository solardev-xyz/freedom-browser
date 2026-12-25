const {
  Wallet,
  Transaction,
  TypedDataEncoder,
  verifyMessage,
  verifyTypedData,
  getBytes,
} = require('ethers');

// Anvil/Hardhat-default test key — well-known, never funded on mainnet.
const TEST_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const testWallet = new Wallet(TEST_PRIVATE_KEY);

const mockIdentity = {
  isUnlocked: jest.fn(),
  exportPrivateKey: jest.fn(),
};
const mockResetVaultAutoLockTimer = jest.fn();

const mockGetWalletRecord = jest.fn();
const mockRecordRemoteAddressCheck = jest.fn();
const mockRemoteBackend = {
  getAddress: jest.fn(),
  signTransaction: jest.fn(),
  signMessage: jest.fn(),
  signTypedData: jest.fn(),
  sendTransaction: jest.fn(),
};
const mockCreateRemoteBackend = jest.fn(() => mockRemoteBackend);

// The identity core's signing (freedom-core design 0002), simulated with
// ethers and the test key: the real core matches ethers byte for byte
// (freedom-core's vectors/signing.json). mockIdentity drives the lock and
// the key; mockCore records every call.
const mockCore = { calls: [] };
const { mintPageToken } = require('../../../test/helpers/page-tokens');
const { testDappV4Text, ETH_SIG_UTIL_V4 } = require('../../../test/helpers/metamask-test-dapp');

jest.mock('../core/vault-backend', () => ({
  vaultBackend: require('../../../test/helpers/simulated-vault-core').simulatedVaultBackend(
    mockIdentity,
    mockCore
  ),
}));
const coreCalls = (method) => mockCore.calls.filter(([name]) => name === method);
const mockRecordLedgerAddressCheck = jest.fn();
jest.mock('../identity-manager', () => ({
  getWalletRecord: (...args) => mockGetWalletRecord(...args),
  recordLedgerAddressCheck: (...args) => mockRecordLedgerAddressCheck(...args),
  recordRemoteAddressCheck: (...args) => mockRecordRemoteAddressCheck(...args),
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// Which account signs at an index, as the identity core answers it
// (`accounts.resolve`, freedom-browser #1566) over the record the test's
// getWalletRecord gives there; or, where a test sets `mockAccounts.meta`
// (or `fail`), over that whole file, as the core reads it.
const mockAccounts = { meta: null, fail: null };
jest.mock('./account-resolve', () => {
  const core = require('../../../test/helpers/accounts-resolve-core');
  // The vault's key, at any index or path, is the simulation's.
  const derive = () => new (require('ethers').Wallet)(mockIdentity.exportPrivateKey()).address;
  const byIndex = core.accountResolveByIndex((index) => mockGetWalletRecord(index), {
    unlocked: () => mockIdentity.isUnlocked(),
    derive,
  });
  const overFile = byIndex.createAccountResolve((query, caller) =>
    core.fakeAccountsCore(() => mockAccounts.meta, { unlocked: () => mockIdentity.isUnlocked(), fail: mockAccounts.fail, derive })(query, caller)
  );
  const pick = () => (mockAccounts.meta || mockAccounts.fail ? overFile : byIndex);
  return { ...byIndex, resolveIndex: (...args) => pick().resolveIndex(...args) };
});
jest.mock('../vault-timer', () => ({
  resetVaultAutoLockTimer: mockResetVaultAutoLockTimer,
}));
jest.mock('./remote/signer', () => ({
  createRemoteBackend: (...args) => mockCreateRemoteBackend(...args),
}));

const { getSigner } = require('./signers');

beforeEach(() => {
  mockAccounts.meta = null;
  mockAccounts.fail = null;
  mockIdentity.isUnlocked.mockReset().mockReturnValue(true);
  mockIdentity.exportPrivateKey.mockReset().mockReturnValue(TEST_PRIVATE_KEY);
  mockGetWalletRecord
    .mockReset()
    .mockReturnValue({ index: 0, name: 'Main Wallet', type: 'mnemonic' });
  mockResetVaultAutoLockTimer.mockClear();
  mockCore.calls = [];
});


// A Safe 1.4.1 SafeTx and SafeMessage as EIP-712 typed data, the shapes a
// Safe's owners sign (built here, as Safe's contracts hash them).
const SAFE_DOMAIN_TYPE = [
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];
function safeTxTypedData(safeAddress, data) {
  return {
    types: {
      EIP712Domain: SAFE_DOMAIN_TYPE,
      SafeTx: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
        { name: 'operation', type: 'uint8' },
        { name: 'safeTxGas', type: 'uint256' },
        { name: 'baseGas', type: 'uint256' },
        { name: 'gasPrice', type: 'uint256' },
        { name: 'gasToken', type: 'address' },
        { name: 'refundReceiver', type: 'address' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    domain: { verifyingContract: safeAddress, chainId: 100 },
    primaryType: 'SafeTx',
    message: { ...data },
  };
}
function safeMessageTypedData(safeAddress, digest) {
  return {
    types: { EIP712Domain: SAFE_DOMAIN_TYPE, SafeMessage: [{ name: 'message', type: 'bytes' }] },
    domain: { chainId: 100, verifyingContract: safeAddress },
    primaryType: 'SafeMessage',
    message: { message: digest },
  };
}

describe('getSigner (vault-backed)', () => {
  test('rejects an invalid wallet index up front', async () => {
    await expect(getSigner(-1)).rejects.toThrow('Invalid wallet index');
    await expect(getSigner('0')).rejects.toThrow('Invalid wallet index');
  });

  test('getAddress resolves the address for the wallet index', async () => {
    const signer = await getSigner(0);
    await expect(signer.getAddress()).resolves.toBe(testWallet.address);
    // The core's answer for the account its key signs as (the vault gate's
    // `accounts.resolve`, Codex's eighth look at #1566): no other lookup.
    expect(coreCalls('keys.addresses')).toEqual([]);
  });

  test('signMessage matches ethers Wallet.signMessage for plain text', async () => {
    const signer = await getSigner(0);
    const signature = await signer.signMessage('hello freedom');
    expect(signature).toBe(await testWallet.signMessage('hello freedom'));
    expect(verifyMessage('hello freedom', signature)).toBe(testWallet.address);
  });

  test.each([
    ['hex-encoded text', '0x48656c6c6f'],
    ['binary data that is not valid UTF-8', '0xfffefd00010203deadbeef'],
    ['a 32-byte hash', '0x' + 'ab'.repeat(32)],
  ])('signMessage treats 0x-hex input as raw bytes: %s', async (_label, hexMessage) => {
    const signer = await getSigner(0);
    const signature = await signer.signMessage(hexMessage);
    expect(signature).toBe(await testWallet.signMessage(getBytes(hexMessage)));
    expect(verifyMessage(getBytes(hexMessage), signature)).toBe(testWallet.address);
  });

  test('signTypedData accepts a full EIP-712 payload including EIP712Domain in types', async () => {
    const signer = await getSigner(0);
    const domain = { name: 'Test', version: '1', chainId: 1 };
    const types = {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
      Mail: [{ name: 'contents', type: 'string' }],
    };
    const message = { contents: 'gm' };

    const signature = await signer.signTypedData({ domain, types, primaryType: 'Mail', message });
    expect(verifyTypedData(domain, { Mail: types.Mail }, message, signature)).toBe(
      testWallet.address
    );

    // dApps also send the payload as a JSON string (eth_signTypedData_v4)
    const fromJson = await signer.signTypedData(
      JSON.stringify({ domain, types, primaryType: 'Mail', message })
    );
    expect(fromJson).toBe(signature);
  });

  test('getAddress memoizes: the first answer is the signer\'s address', async () => {
    const signer = await getSigner(0);
    await expect(signer.getAddress()).resolves.toBe(testWallet.address);
    // The vault's key changes (a vault restored from another phrase, say):
    // this signer keeps the address it was built for.
    mockIdentity.exportPrivateKey.mockReturnValue('0x' + '11'.repeat(32));
    await expect(signer.getAddress()).resolves.toBe(testWallet.address);
    expect(coreCalls('keys.addresses')).toEqual([]);
  });

  test('the core gets a key reference and wire-form inputs, never a key', async () => {
    const signer = await getSigner(0);
    await signer.signTransaction({
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: 1000n,
      gasLimit: 21000,
      gasPrice: '7',
      nonce: 3,
      chainId: 100,
      type: 0,
    });
    const [, key, tx] = coreCalls('sign.transaction')[0];
    expect(key).toEqual({ kind: 'account', index: 0 });
    expect(tx).toEqual({
      type: 0,
      chain_id: '100',
      nonce: '3',
      gas_limit: '21000',
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '1000',
      data: '0x',
      gas_price: '7',
    });
  });

  test('x402-style BigInt and byte values reach the core as strings and hex', async () => {
    const signer = await getSigner(0);
    const types = {
      TransferWithAuthorization: [
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    };
    const domain = { name: 'USD Coin', version: '2', chainId: 8453n };
    const message = { value: 10000n, nonce: new Uint8Array(32).fill(0x42) };
    const signature = await signer.signTypedData({
      domain,
      types,
      primaryType: 'TransferWithAuthorization',
      message,
    });
    const [, , data] = coreCalls('sign.typed_data')[0];
    expect(data.domain.chainId).toBe('8453');
    expect(data.message).toEqual({ value: '10000', nonce: '0x' + '42'.repeat(32) });
    expect(verifyTypedData(domain, types, message, signature)).toBe(testWallet.address);
  });

  test('a lock right after the core signs does not discard the signature', async () => {
    const signer = await getSigner(0);
    // The simulated core locks the vault as soon as it has signed (its
    // first key use is the address lookup, the second the signature).
    let uses = 0;
    mockIdentity.exportPrivateKey.mockImplementation(() => {
      uses += 1;
      if (uses === 2) queueMicrotask(() => mockIdentity.isUnlocked.mockReturnValue(false));
      return TEST_PRIVATE_KEY;
    });
    await expect(signer.signMessage('just in time')).resolves.toBe(
      await testWallet.signMessage('just in time')
    );
  });

  test('a diamond-shaped type graph is refused before any backend walks it', async () => {
    // 40 levels: ethers' TypedDataEncoder would visit 2^40 paths.
    const types = {};
    for (let level = 0; level < 40; level += 1) {
      types[`T${level}`] = [
        { name: 'a', type: `A${level}` },
        { name: 'b', type: `B${level}` },
      ];
      types[`A${level}`] = [{ name: 'x', type: `T${level + 1}` }];
      types[`B${level}`] = [{ name: 'x', type: `T${level + 1}` }];
    }
    types.T40 = [{ name: 'v', type: 'uint8' }];
    const started = Date.now();
    await expect((await getSigner(0)).signTypedData({ domain: {}, types, message: {} })).rejects.toThrow(
      'too many nested types'
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(mockCore.calls).toEqual([]);
  });

  test('the type-graph guard is linear on malformed type text', async () => {
    // Many '[' then a newline: an unanchored /\[.*$/ would rescan from each.
    const type = 'Inner' + '['.repeat(200000) + '\nx';
    const types = { Outer: [{ name: 'f', type }], Inner: [{ name: 'v', type: 'uint8' }] };
    const { assertBoundedTypeGraph } = require('./signing-utils');
    const started = Date.now();
    assertBoundedTypeGraph(types);
    expect(Date.now() - started).toBeLessThan(100);
  });

  test('the type-graph guard refuses non-string field types without coercing them', () => {
    // A nested array would be stringified level by level: quadratic.
    let type = 'x'.repeat(1000);
    for (let level = 0; level < 2000; level += 1) type = [type, 1];
    const types = { Outer: [{ name: 'f', type }] };
    const { assertBoundedTypeGraph } = require('./signing-utils');
    const started = Date.now();
    expect(() => assertBoundedTypeGraph(types)).toThrow('field types must be strings');
    expect(Date.now() - started).toBeLessThan(100);
    for (const bad of [undefined, null, 7, {}]) {
      expect(() => assertBoundedTypeGraph({ M: [{ name: 'f', type: bad }] })).toThrow(
        'field types must be strings'
      );
    }
  });

  test('the type-graph guard bounds its work before scanning shared field arrays', () => {
    const { assertBoundedTypeGraph } = require('./signing-utils');
    // A structured clone keeps aliases: 16,000 types sharing one 16,000-field
    // array is a small message but 256 million field visits.
    const shared = Array.from({ length: 16000 }, (_, i) => ({ name: `f${i}`, type: 'uint8' }));
    const types = Object.fromEntries(Array.from({ length: 16000 }, (_, i) => [`T${i}`, shared]));
    const started = Date.now();
    expect(() => assertBoundedTypeGraph(structuredClone(types))).toThrow('too many');
    expect(Date.now() - started).toBeLessThan(1000);
    // Below the type cap, the shared array still counts once per type.
    const few = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`T${i}`, shared.slice(0, 6)])
    );
    expect(() => assertBoundedTypeGraph(few)).toThrow('too many fields');
    // The core's limits themselves are accepted.
    const atLimit = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`T${i}`, shared.slice(0, 256)])
    );
    expect(() => assertBoundedTypeGraph(atLimit)).not.toThrow();
    // EIP712Domain is stripped before the core sees it, so it isn't counted:
    // 256 message types, and 1,024 message fields, each plus the domain.
    const domain = [{ name: 'name', type: 'string' }];
    const maxTypes = Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [`T${i}`, shared.slice(0, 1)])
    );
    expect(() => assertBoundedTypeGraph({ ...maxTypes, EIP712Domain: domain })).not.toThrow();
    expect(() => assertBoundedTypeGraph({ ...atLimit, EIP712Domain: domain })).not.toThrow();
  });

  test('a field named __proto__ reaches the core as data', () => {
    // (ethers' own Wallet.signTypedData drops it; the core's encoder keeps
    // it, so the conversion must too.)
    const { toCoreTypedData } = require('./signing-utils');
    const types = { M: [{ name: '__proto__', type: 'uint256' }] };
    const message = JSON.parse('{"__proto__": "7"}');
    const data = toCoreTypedData({ domain: { name: 'x' }, types, message });
    expect(Object.getOwnPropertyNames(data.message)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(data.message, '__proto__').value).toBe('7');
    expect(JSON.stringify(data.message)).toBe('{"__proto__":"7"}');
  });

  test('a 0x message must be well-formed hex', async () => {
    const signer = await getSigner(0);
    await expect(signer.signMessage('0xzz')).rejects.toThrow('Invalid hex message');
    await expect(signer.signMessage('0x123')).rejects.toThrow('Invalid hex message');
    expect(coreCalls('sign.message')).toHaveLength(0);
  });

  test('a transaction from another address is refused before the core signs', async () => {
    const signer = await getSigner(0);
    await expect(
      signer.signTransaction({
        from: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        chainId: 1,
        gasLimit: 21000,
        type: 0,
      })
    ).rejects.toThrow('transaction from address mismatch');
    expect(coreCalls('sign.transaction')).toHaveLength(0);
  });

  // freedom-core #88: the core signs only the digest passed as
  // expected_hash. A dApp's request passes the hash the user confirmed; a
  // request changed after that (here, by calling the signer with other
  // data, as a test hook) is refused by the core, and nothing is signed.
  test('typed data is signed only over the confirmed hash', async () => {
    const signer = await getSigner(0);
    const typed = {
      domain: { name: 'D' },
      types: { M: [{ name: 'v', type: 'uint8' }] },
      message: { v: 1 },
    };
    const confirmed = TypedDataEncoder.hash(typed.domain, typed.types, typed.message);
    const signature = await signer.signTypedData(typed, { expectedHash: confirmed });
    expect(verifyTypedData(typed.domain, typed.types, typed.message, signature)).toBe(
      testWallet.address
    );
    expect(coreCalls('sign.typed_data').map(([, , , hash]) => hash)).toEqual([confirmed]);
    // No second hash: the confirmed one is the digest.
    expect(coreCalls('typed_data.hash')).toEqual([]);

    mockCore.calls = [];
    const altered = { ...typed, message: { v: 2 } };
    await expect(signer.signTypedData(altered, { expectedHash: confirmed })).rejects.toThrow(
      'not the confirmed one'
    );
    expect(coreCalls('sign.typed_data').map(([, , , hash]) => hash)).toEqual([confirmed]);
  });

  // freedom-core design 0016, SAFE-3: a Safe's owners sign only through the
  // core's own Safe steps (`safe.sign_owner`, `safe.message_sign`), so no
  // signer takes a Safe approval: refused before anything is sent.
  test('a Safe approval is refused, nothing sent', async () => {
    const id = mockCore.approvals.openSafeApproval({ page: null });
    mockCore.approvals.calls.length = 0;
    mockCore.calls = [];
    await expect(getSigner(0, { safe: { id, page: null } })).rejects.toThrow(
      "A Safe's owners sign through the Safe's own steps"
    );
    expect(mockCore.approvals.calls).toEqual([]);
    expect(mockCore.calls).toEqual([]);
  });

  // #88: a primaryType that isn't the inferred root is warned about, and
  // approving signs as ethers does: over the inferred root.
  test.each([
    [
      'another declared type',
      { Person: [{ name: 'n', type: 'string' }], Mail: [{ name: 'p', type: 'Person' }] },
      'Person',
      { p: { n: 'x' } },
    ],
    ['true, beside a struct named true', { true: [{ name: 'v', type: 'uint8' }] }, true, { v: 1 }],
    [
      'false, beside a struct named false',
      { false: [{ name: 'v', type: 'uint8' }] },
      false,
      { v: 1 },
    ],
    ['null, beside a struct named null', { null: [{ name: 'v', type: 'uint8' }] }, null, { v: 1 }],
  ])(
    'approving a primaryType mismatch (%s) signs over the inferred root',
    async (_label, types, primaryType, message) => {
      const domain = { name: 'D', chainId: 1 };
      const hash = TypedDataEncoder.hash(domain, types, message);
      const signature = await (await getSigner(0)).signTypedData(
        { domain, types, primaryType, message },
        { expectedHash: hash }
      );
      expect(signature).toBe(await testWallet.signTypedData(domain, types, message));
    }
  );

  // Main's own typed data (SafeTx, SafeMessage, x402) has no prompt of
  // its own: the core hashes it with typed_data.hash right before signing,
  // and the signature passes that hash (#88).
  test("main's own typed data is hashed by the core, and that hash passed", async () => {
    const signer = await getSigner(0);
    const typed = {
      domain: { chainId: 100 },
      types: { M: [{ name: 'v', type: 'uint256' }] },
      message: { v: 7n },
    };
    await signer.signTypedData(typed);
    const [[, hashed]] = coreCalls('typed_data.hash');
    expect(hashed).toEqual({ domain: { chainId: 100 }, types: typed.types, message: { v: '7' } });
    const [[, , signed, expectedHash]] = coreCalls('sign.typed_data');
    expect(signed).toEqual(hashed);
    expect(expectedHash).toBe(TypedDataEncoder.hash(typed.domain, typed.types, typed.message));
  });

  // A SafeTx and a SafeMessage on main's word alone: the core refuses each
  // before the key (cored 0.16.0, design 0012 APR-4b), and nothing here
  // presents a Safe approval for them (SAFE-3: the core's Safe steps sign).
  test.each([
    [
      'SafeTx',
      () =>
        safeTxTypedData('0x1234567890AbcdEF1234567890aBcdef12345678', {
          to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
          value: '5',
          data: '0x',
          operation: 0,
          safeTxGas: '0',
          baseGas: '0',
          gasPrice: '0',
          gasToken: '0x0000000000000000000000000000000000000000',
          refundReceiver: '0x0000000000000000000000000000000000000000',
          nonce: 3,
        }),
    ],
    ['SafeMessage', () => safeMessageTypedData('0x1234567890AbcdEF1234567890aBcdef12345678', '0x' + '5e'.repeat(32))],
  ])("a vault owner's signature over a %s on main's word alone is refused before the key", async (_label, build) => {
    const typedData = build();
    await expect((await getSigner(0)).signTypedData(typedData)).rejects.toMatchObject({
      code: 'SIGNING_NOT_CONFIRMED',
      reason: 'no_token',
    });
  });

  test('a core result for another key or another request is refused', async () => {
    const signer = await getSigner(0);
    await signer.getAddress();
    // The core (simulated) signs with a different key from now on.
    mockIdentity.exportPrivateKey.mockReturnValue('0x' + '11'.repeat(32));
    await expect(signer.signMessage('hi')).rejects.toThrow('does not match');
    await expect(
      signer.signTypedData({
        domain: {},
        types: { M: [{ name: 'v', type: 'uint8' }] },
        message: { v: 1 },
      })
    ).rejects.toThrow('does not match');
    await expect(
      signer.signTransaction({ chainId: 1, gasLimit: 21000, gasPrice: 1, type: 0, nonce: 0 })
    ).rejects.toThrow('does not match');
    expect(mockResetVaultAutoLockTimer).not.toHaveBeenCalledTimes(4);
  });

  test('signTransaction returns a serialized signed tx recoverable to the wallet', async () => {
    const signer = await getSigner(0);
    const signedTx = await signer.signTransaction({
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '1000',
      gasLimit: '21000',
      maxFeePerGas: '2000000000',
      maxPriorityFeePerGas: '1000000000',
      nonce: 7,
      chainId: 8453,
      type: 2,
    });

    const parsed = Transaction.from(signedTx);
    expect(parsed.from).toBe(testWallet.address);
    expect(parsed.nonce).toBe(7);
    expect(parsed.chainId).toBe(8453n);
    expect(parsed.to).toBe('0x209693Bc6afc0C5328bA36FaF03C514EF312287C');
  });

  test('every method rejects when the vault is locked', async () => {
    mockIdentity.isUnlocked.mockReturnValue(false);
    const signer = await getSigner(0);
    await expect(signer.getAddress()).rejects.toThrow(/locked/i);
    await expect(signer.signMessage('x')).rejects.toThrow(/locked/i);
    await expect(signer.signTypedData({ domain: {}, types: {}, message: {} })).rejects.toThrow(
      /locked/i
    );
    await expect(signer.signTransaction({ chainId: 1 })).rejects.toThrow(/locked/i);
    expect(mockResetVaultAutoLockTimer).not.toHaveBeenCalled();
  });

  test('successful signing resets the vault auto-lock timer', async () => {
    const signer = await getSigner(0);
    await signer.signMessage('keep the vault alive');
    expect(mockResetVaultAutoLockTimer).toHaveBeenCalledTimes(1);
  });

  test('an unknown wallet record falls through to the vault backend', async () => {
    mockGetWalletRecord.mockReturnValue(null);
    const signer = await getSigner(3);
    await expect(signer.getAddress()).resolves.toBe(testWallet.address);
    expect(coreCalls('keys.addresses')).toEqual([]);
  });

  // Codex's eighth look at #1566: the address a vault signature is checked
  // against is the one the core answered for the account (its key at the
  // record's path, from the vault gate), never the file's stored address
  // nor the core's list, which an unrelated row can fail.
  test("an account at an explicit path: its address is the core's answer for it, and its signature is checked against it", async () => {
    const path = "m/44'/60'/0'/0/2";
    mockGetWalletRecord.mockReturnValue({ index: 1000000, type: 'mnemonic', path, address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' });
    const { vaultBackend } = require('../core/vault-backend');
    vaultBackend.accounts = { list: jest.fn(async () => Promise.reject(new Error('an unrelated row the list fails on'))) };

    const signer = await getSigner(1000000);
    await expect(signer.getAddress()).resolves.toBe(testWallet.address);
    expect(vaultBackend.accounts.list).not.toHaveBeenCalled();
    expect(coreCalls('keys.addresses')).toEqual([]);
    expect(verifyMessage('hello freedom', await signer.signMessage('hello freedom'))).toBe(
      testWallet.address
    );

    // A core that signs with another key than the one it answered for is refused.
    const again = await getSigner(1000000);
    await again.getAddress();
    mockIdentity.exportPrivateKey.mockReturnValue('0x' + '11'.repeat(32));
    await expect(again.signMessage('hello freedom')).rejects.toThrow('does not match');
  });
});

// A site's standing rule (freedom-core design 0012, APB-1b): the page's
// signature presents `{ standing }` under its PageContext, and the core
// judges it; a flagged dApp send's `rule` reply reaches the dispatcher.
describe('getSigner: a standing rule, and "Always allow"', () => {
  const PAGE = Object.freeze({
    origin: 'https://app.example',
    top_origin: 'https://app.example',
    frame: 1,
    navigation: 2,
    agent: false,
  });
  const approvals = () => mockCore.approvals;
  const signed = (method) =>
    approvals()
      .calls.filter((call) => call.method === method)
      .at(-1);
  const TYPED = {
    domain: { name: 'Permit', chainId: 100, verifyingContract: '0x' + '11'.repeat(20) },
    types: { Permit: [{ name: 'value', type: 'uint256' }] },
    primaryType: 'Permit',
    message: { value: '1' },
  };

  beforeEach(() => {
    mockCore.approvals?.reset();
  });

  test("a rule's signature goes under its page with `{ standing }`, its typed data viewed on the page's chain", async () => {
    approvals().setStanding(() => ({ covered: true }));
    const signer = await getSigner(0, { page: PAGE, standing: {}, chainId: 100 });
    const signature = await signer.signMessage('hello');
    expect(verifyMessage('hello', signature)).toBe(testWallet.address);
    expect(signed('sign.message')).toMatchObject({
      page: PAGE,
      params: { authorization: { standing: {} } },
    });
    const hash = TypedDataEncoder.hash(TYPED.domain, TYPED.types, TYPED.message);
    await signer.signTypedData(TYPED, { expectedHash: hash });
    expect(signed('sign.typed_data')).toMatchObject({
      page: PAGE,
      params: { primary_type: 'Permit', chain_id: '100', authorization: { standing: {} } },
    });
    // A send's pause rides with it.
    await (await getSigner(0, { page: PAGE, standing: { paused: false } })).signTransaction({
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '0',
      data: '0x095ea7b3',
      gasLimit: '50000',
      gasPrice: '7',
      nonce: 1,
      chainId: 100,
      type: 0,
    });
    expect(signed('sign.transaction')).toMatchObject({
      page: PAGE,
      params: { authorization: { standing: { paused: false } } },
    });
  });

  // freedom-core #702 (cored 0.48.0): a rule's send passes the core's own
  // `send.expect` beside `{ standing }`, unchanged (page-core-sends.js).
  test("a rule's send goes with the expect it was given, beside { standing }; none without one", async () => {
    approvals().setStanding(() => ({ covered: true }));
    const tx = {
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '0',
      data: '0x095ea7b3',
      gasLimit: '50000',
      gasPrice: '7',
      nonce: 1,
      chainId: 100,
      type: 0,
    };
    const sender = { address: testWallet.address, kind: 'vault' };
    await (await getSigner(0, { page: PAGE, standing: { paused: false }, expect: sender })).signTransaction(tx);
    expect(signed('sign.transaction')).toMatchObject({
      page: PAGE,
      params: { authorization: { standing: { paused: false } }, expect: sender },
    });
    await (await getSigner(0, { page: PAGE, standing: { paused: false } })).signTransaction(tx);
    expect(signed('sign.transaction').params).not.toHaveProperty('expect');
  });

  // freedom-core #702: the core's refusal of the account it would sign as
  // keeps vault-backend.js's words, with no "signing failed" before them,
  // its code and data at the top. A shared index as vault-backend.js maps
  // it (`ACCOUNT_AMBIGUOUS`, the core's data kept: Codex's review of #1566
  // after the 0.48.0 merge).
  test("a signature refused signer_changed or for a shared index keeps the core's refusal as it is", async () => {
    const refusals = [
      Object.assign(new Error('The account changed while you were approving; nothing was signed. Please review it again.'), {
        name: 'VaultBackendError',
        code: 'signer_changed',
        data: { index: 0 },
      }),
      Object.assign(new Error("Two accounts in your wallet have this account's number, so Freedom can't tell which one this is."), {
        name: 'VaultBackendError',
        code: 'ACCOUNT_AMBIGUOUS',
        data: { code: 'ACCOUNT_INDEX_SHARED' },
      }),
    ];
    const hash = TypedDataEncoder.hash(TYPED.domain, TYPED.types, TYPED.message);
    for (const refusal of refusals) {
      approvals().setStanding(() => {
        throw refusal;
      });
      const signer = await getSigner(0, { page: PAGE, standing: {}, chainId: 100 });
      const message = await signer.signMessage('hello').catch((err) => err);
      expect(message).toBe(refusal);
      expect(message).toMatchObject({ code: refusal.code, data: refusal.data });
      expect(message.message).not.toMatch(/signing failed/i);
      await expect(signer.signTypedData(TYPED, { expectedHash: hash })).rejects.toBe(refusal);
    }
  });

  // A rule's send expecting the vault's signer (freedom-core #702) whose
  // index the core answers with a device by the time the signer is made (its
  // route changed after page-core-sends listed it): refused, nothing asked
  // of the device or the core.
  test.each(['remote', 'ledger'])('a vault signer expected, the index now a %s: refused signer_changed, nothing asked', async (type) => {
    mockGetWalletRecord.mockReturnValue({ index: 0, name: 'Moved', type, address: testWallet.address, path: "44'/60'/0'/0/0" });
    mockCreateRemoteBackend.mockClear();
    const sender = { address: testWallet.address, kind: 'vault' };
    await expect(getSigner(0, { page: PAGE, standing: { paused: false }, expect: sender })).rejects.toMatchObject({
      code: 'signer_changed',
      data: { index: 0 },
    });
    expect(mockCreateRemoteBackend).not.toHaveBeenCalled();
    expect(approvals().calls).toEqual([]);
    // With no expectation, the device's own route stands.
    await expect(getSigner(0, { page: PAGE, standing: { paused: false } })).resolves.toBeDefined();
  });

  test('a rule the core refuses is a confirmation refused, with its reason; no page, no rule', async () => {
    approvals().setStanding(() => ({ covered: false, reason: 'custody' }));
    const refused = await (await getSigner(0, { page: PAGE, standing: {} }))
      .signMessage('hello')
      .catch((err) => err);
    expect(refused).toMatchObject({ code: 'SIGNING_NOT_CONFIRMED', reason: 'custody' });
    expect(refused.message).toBe('Signing was not confirmed: the agent holds this tab');
    // `{ standing }` without a page is never sent: a rule answers only a page.
    await (await getSigner(0, { standing: {} })).signMessage('hello');
    expect(signed('sign.message')).toMatchObject({ page: null, params: { account: 0 } });
    expect(signed('sign.message').params).not.toHaveProperty('authorization');
  });

  test("a flagged dApp send: the core's `rule` reply reaches `onRule` once signed", async () => {
    const send = {
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '0',
      data: '0x095ea7b3',
      gasLimit: '50000',
      gasPrice: '7',
      chainId: 100,
      origin: PAGE.origin,
    };
    const page = { handle: 'c'.repeat(64), context: PAGE };
    const heard = [];
    for (const remember of [true, false]) {
      const confirmation = await mintPageToken('dapp-send', 0, send, page, { remember });
      await (await getSigner(0, { confirmation, onRule: (rule) => heard.push(rule) })).signTransaction({
        ...send,
        nonce: 1,
        type: 0,
      });
    }
    // The dApp file is the core's (APB-2): the core decides the rule as it
    // signs, and this page's grant doesn't expose the account.
    expect(heard).toEqual([{ added: false, reason: 'not_exposed' }, null]);
  });

  // Design 0012, PHN-2 ("A phone payment's rule"): a phone's send is a core
  // job. Main spends nothing and holds no receipt; the token goes to the job
  // as its authorization, under the page it was minted for, with the send
  // it bound, and the core's reply says what became of "Always allow"
  // (`rule`), written only once the payment's transaction matched.
  test("a phone's flagged dApp send: main spends nothing; the token and its send go to the core's job, and its `rule` reaches `onRule`", async () => {
    const record = {
      index: 1000001,
      type: 'remote',
      address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    };
    mockGetWalletRecord.mockReturnValue(record);
    const hash = '0x' + 'ab'.repeat(32);
    const replies = [
      { hash, outcome: 'verified', job: 'j-1', rule: { added: true } },
      { hash, outcome: 'unverified', job: 'j-2' },
    ];
    mockRemoteBackend.sendTransaction.mockReset();
    const send = {
      to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      value: '0',
      data: '0x095ea7b3',
      gasLimit: '50000',
      gasPrice: '7',
      chainId: 100,
      origin: PAGE.origin,
    };
    const page = { handle: 'c'.repeat(64), context: PAGE };
    const heard = [];
    for (const remember of [true, false]) {
      const reply = replies.shift();
      mockRemoteBackend.sendTransaction.mockImplementationOnce(async () => reply);
      const confirmation = await mintPageToken('dapp-send', record.index, send, page, {
        remember,
        phone: true,
      });
      expect(confirmation.payload.tx).toMatchObject({ to: send.to, data: send.data });
      const signer = await getSigner(record.index, {
        confirmation,
        onRule: (rule) => heard.push(rule),
      });
      await expect(signer.sendTransaction({ ...send, nonce: 1, type: 0 })).resolves.toBe(reply);
      expect(mockRemoteBackend.sendTransaction).toHaveBeenLastCalledWith(
        { ...send, nonce: 1, type: 0 },
        {
          authorization: { token: confirmation.token, kind: 'dapp-send', handle: page.handle },
          page: PAGE,
          // The send the token bound, exactly.
          payload: { tx: confirmation.payload.tx },
        }
      );
    }
    // The core's word, once its payment showed; none for a send not flagged.
    expect(heard).toEqual([{ added: true }, null]);
    expect(approvals().calls.filter((call) => call.method === 'approval.spend')).toEqual([]);
    expect(approvals().calls.filter((call) => call.method === 'approval.remember')).toEqual([]);
  });
});

describe('getSigner (a Ledger account)', () => {
  const LEDGER_RECORD = {
    index: 2,
    name: 'My Stax',
    address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    type: 'ledger',
    path: "44'/60'/0'/0/0",
  };

  beforeEach(() => {
    mockGetWalletRecord.mockReturnValue(LEDGER_RECORD);
  });

  // LDG-3's PR 14: the core drives every Ledger (wallet/signers.js
  // `createCoreLedgerBackend`, tested against a scripted core, main's relay
  // and a device in ledger/signer.core.test.js); main's hw-app-eth backend
  // is gone, so there is nothing else a Ledger's signer could be built on.
  test('no JS Ledger backend is left to route to', () => {
    for (const removed of [
      './ledger/signer',
      './ledger/transport',
      './ledger/ledger-backend-kind',
    ]) {
      expect(() => require.resolve(removed)).toThrow(/Cannot find module/);
    }
  });

  test("a Ledger's signer is built without touching the core or the device", async () => {
    await getSigner(2);
    expect(mockCore.calls).toEqual([]);
  });

  test('vault and ledger signers do not advertise the sendTransaction capability', async () => {
    expect((await getSigner(2)).sendTransaction).toBeUndefined();
    mockGetWalletRecord.mockReturnValue({ index: 0, name: 'Main Wallet', type: 'mnemonic' });
    expect((await getSigner(0)).sendTransaction).toBeUndefined();
  });

  test('a deleted hardware account fails loudly instead of falling through to the vault', async () => {
    // Deleting a Ledger leaves no record, so the type check can't fire.
    // A stale reference to its index (dApp permission, publisher identity)
    // must not reach the vault backend, which would derive and sign with a
    // phantom mnemonic key at that index.
    mockGetWalletRecord.mockReturnValue(null);
    await expect(getSigner(1000000)).rejects.toThrow('Device account no longer exists');
    expect(mockCore.calls).toEqual([]);
  });
});

describe('getSigner (safe records)', () => {
  test('throws: a Safe is an account, not a signer', async () => {
    mockGetWalletRecord.mockReturnValue({
      index: 5,
      name: 'Joint account',
      address: '0x41aD4887971f90BB3fE4d83eCa65177281283261',
      type: 'safe',
    });
    await expect(getSigner(5)).rejects.toThrow(/Safe account.*cannot sign directly/i);
    expect(mockIdentity.exportPrivateKey).not.toHaveBeenCalled();
  });
});

describe('getSigner (remote-backed dispatch)', () => {
  const REMOTE_RECORD = {
    index: 4,
    name: 'My Phone',
    address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    type: 'remote',
  };

  beforeEach(() => {
    mockGetWalletRecord.mockReturnValue(REMOTE_RECORD);
    mockRemoteBackend.getAddress.mockReset().mockResolvedValue(REMOTE_RECORD.address);
    mockRemoteBackend.signMessage.mockReset().mockResolvedValue('0xsig');
    mockRemoteBackend.sendTransaction.mockReset().mockResolvedValue('0xhash');
    mockCreateRemoteBackend.mockClear();
  });

  test('routes to the remote backend built from the wallet record, never the vault', async () => {
    const signer = await getSigner(4);
    await expect(signer.getAddress()).resolves.toBe(REMOTE_RECORD.address);
    expect(mockCreateRemoteBackend).toHaveBeenCalledWith(REMOTE_RECORD, {
      onAddressCheck: expect.any(Function),
    });
    // No key of the vault's is asked (the core's answer says only whether
    // it is locked).
    expect(mockIdentity.exportPrivateKey).not.toHaveBeenCalled();
  });

  test("keeps what the phone's answer showed on the record (#1078)", async () => {
    await getSigner(4);
    const [, { onAddressCheck }] = mockCreateRemoteBackend.mock.calls[0];

    onAddressCheck(true);
    expect(mockRecordRemoteAddressCheck).toHaveBeenLastCalledWith(4, true);
    onAddressCheck(false);
    expect(mockRecordRemoteAddressCheck).toHaveBeenLastCalledWith(4, false);
  });

  test("advertises the backend sendTransaction capability, and returns the core's reply", async () => {
    const reply = { hash: '0x' + 'ab'.repeat(32), outcome: 'unverified', job: 'j-1' };
    mockRemoteBackend.sendTransaction.mockResolvedValue(reply);
    const signer = await getSigner(4);
    const tx = { to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', chainId: 100 };
    await expect(signer.sendTransaction(tx)).resolves.toBe(reply);
    // Main's own send: no authorization, no page, and the send in the
    // core's form, a fee or gas limit main quoted none for named as zero.
    expect(mockRemoteBackend.sendTransaction).toHaveBeenCalledWith(tx, {
      page: null,
      payload: {
        tx: {
          type: 2,
          chain_id: '100',
          gas_limit: '0',
          to: tx.to,
          value: '0',
          data: '0x',
          max_fee_per_gas: '0',
          max_priority_fee_per_gas: '0',
        },
      },
    });
  });

  test("a send's quoted gas and fees go in the core's form, with no nonce: the phone picks its own", async () => {
    const signer = await getSigner(4);
    const to = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
    await signer.sendTransaction({
      to,
      value: '1000',
      data: '0xabcdef',
      chainId: 100,
      gasLimit: '21000',
      gasPrice: '7',
    });
    await signer.sendTransaction({
      to,
      value: '1000',
      chainId: 100,
      gasLimit: 21000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
    });
    const [[, legacy], [, eip1559]] = mockRemoteBackend.sendTransaction.mock.calls;
    expect(legacy.payload.tx).toEqual({
      type: 0,
      chain_id: '100',
      gas_limit: '21000',
      to,
      value: '1000',
      data: '0xabcdef',
      gas_price: '7',
    });
    expect(eip1559.payload.tx).toEqual({
      type: 2,
      chain_id: '100',
      gas_limit: '21000',
      to,
      value: '1000',
      data: '0x',
      max_fee_per_gas: '10',
      max_priority_fee_per_gas: '1',
    });
  });

  test('factory-level normalization applies to remote backends too', async () => {
    const signer = await getSigner(4);
    await signer.signMessage('0x48656c6c6f');
    // Main's own message: the backend makes the payload from the bytes.
    expect(mockRemoteBackend.signMessage).toHaveBeenCalledWith(Buffer.from('Hello', 'utf8'), {
      page: null,
    });
    expect(mockRemoteBackend.signMessage.mock.calls[0][1].payload).toBeUndefined();
  });

  // Design 0012, PHN-2: what the core checks the phone's job under, as a
  // vault signature presents it (`signOptions`), with the `sign.*` payload.
  describe('the job: the authorization and page the core checks, and the payload', () => {
    const PAGE = Object.freeze({
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 2,
      agent: false,
    });
    const TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
    const TYPED = {
      domain: { name: 'Permit', chainId: 100, verifyingContract: '0x' + '11'.repeat(20) },
      types: { Permit: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { value: '1' },
    };
    const HASH = TypedDataEncoder.hash(TYPED.domain, TYPED.types, TYPED.message);
    const { toCoreTypedData } = require('./signing-utils');

    beforeEach(() => {
      mockRemoteBackend.signTypedData.mockReset().mockResolvedValue('0xsig712');
      mockCore.approvals?.reset();
      require('./signing-confirmation')._reset();
    });

    test('a token: `{ token, handle }` under its page, and the payload it bound; main spends nothing', async () => {
      const handle = 'e'.repeat(64);
      const confirmation = await mintPageToken('sign-message', 4, 'hello', {
        handle,
        context: PAGE,
      });
      await (await getSigner(4, { confirmation })).signMessage('hello');
      expect(mockRemoteBackend.signMessage).toHaveBeenCalledWith('hello', {
        authorization: { token: confirmation.token, handle },
        page: PAGE,
        payload: confirmation.payload,
      });
      expect(confirmation.payload).toEqual({ message: '0x68656c6c6f' });
      expect(mockCore.approvals.calls.filter((call) => call.method === 'approval.spend')).toEqual(
        []
      );
    });

    test("typed data's token: the data, `primary_type` and `chain_id` it was minted with, and the confirmed hash", async () => {
      const handle = 'e'.repeat(64);
      const confirmation = await mintPageToken(
        'sign-typed-data',
        4,
        TYPED,
        { handle, context: PAGE },
        { chainId: 100 }
      );
      await (await getSigner(4, { confirmation })).signTypedData(TYPED, { expectedHash: HASH });
      const [, options] = mockRemoteBackend.signTypedData.mock.calls[0];
      expect(options).toEqual({
        expectedHash: HASH,
        digest: HASH,
        job: {
          authorization: { token: confirmation.token, handle },
          page: PAGE,
          payload: {
            typed_data: confirmation.payload.typed_data,
            ...(confirmation.payload.primary_type !== undefined
              ? { primary_type: confirmation.payload.primary_type }
              : {}),
            ...(confirmation.payload.chain_id !== undefined
              ? { chain_id: confirmation.payload.chain_id }
              : {}),
          },
        },
      });
      expect(confirmation.payload.typed_data).toEqual(expect.any(Object));
    });

    // cored 0.40.0 (freedom-core #622): the phone's job signs the bound
    // primary_type's tree, so main checks the confirmed hash against the
    // core's hash of that tree, not of every type.
    test("MetaMask's test dApp's v4 request: the core hashes the bound primary_type's tree, eth-sig-util's hash, which the job and the digest carry", async () => {
      const dapp = testDappV4Text(1);
      const handle = 'e'.repeat(64);
      const confirmation = await mintPageToken(
        'sign-typed-data',
        4,
        dapp,
        { handle, context: PAGE },
        { chainId: 1 }
      );
      expect(confirmation.payload).toMatchObject({ primary_type: 'Mail', chain_id: '1' });
      expect(confirmation.hash).toBe(ETH_SIG_UTIL_V4[1]);
      await (await getSigner(4, { confirmation })).signTypedData(dapp, {
        expectedHash: ETH_SIG_UTIL_V4[1],
      });
      const [hashed] = coreCalls('typed_data.hash');
      expect(hashed[2]).toEqual({ primaryType: 'Mail' });
      expect(mockRemoteBackend.signTypedData.mock.calls[0][1]).toEqual({
        expectedHash: ETH_SIG_UTIL_V4[1],
        digest: ETH_SIG_UTIL_V4[1],
        job: {
          authorization: { token: confirmation.token, handle },
          page: PAGE,
          payload: {
            typed_data: confirmation.payload.typed_data,
            primary_type: 'Mail',
            chain_id: '1',
          },
        },
      });
    });

    test('without a bound primary_type the core refuses the unused Group, and the phone is never asked', async () => {
      await expect((await getSigner(4)).signTypedData(testDappV4Text(1))).rejects.toThrow(
        /ambiguous primary types/
      );
      expect(mockRemoteBackend.signTypedData).not.toHaveBeenCalled();
    });

    test("a standing rule: `{ standing }` under the page, typed data viewed on the page's chain", async () => {
      await (await getSigner(4, { page: PAGE, standing: {}, chainId: 100 })).signTypedData(TYPED, {
        expectedHash: HASH,
      });
      expect(mockRemoteBackend.signTypedData.mock.calls[0][1].job).toEqual({
        authorization: { standing: {} },
        page: PAGE,
        payload: { typed_data: toCoreTypedData(TYPED), primary_type: 'Permit', chain_id: '100' },
      });
      await (await getSigner(4, { page: PAGE, standing: { paused: false } })).sendTransaction({
        to: TO,
        chainId: 100,
      });
      expect(mockRemoteBackend.sendTransaction.mock.calls[0][1]).toMatchObject({
        authorization: { standing: { paused: false } },
        page: PAGE,
        payload: { tx: expect.objectContaining({ to: TO, chain_id: '100' }) },
      });
    });

    test("a Safe owner's `{ safe }` is refused: no phone job opens with a Safe approval", async () => {
      await expect(getSigner(4, { safe: { id: 'safe-approval-1', page: PAGE } })).rejects.toThrow(
        "A Safe's owners sign through the Safe's own steps"
      );
      expect(mockRemoteBackend.signTypedData).not.toHaveBeenCalled();
    });

    test("the caller's last check goes to the job as `beforeSign`, and the signer doesn't run it", async () => {
      const beforeSign = jest.fn(async () => {});
      const signer = await getSigner(4, { page: PAGE, standing: {}, chainId: 100, beforeSign });
      await signer.signMessage('hello');
      await signer.signTypedData(TYPED, { expectedHash: HASH });
      await signer.sendTransaction({ to: TO, chainId: 100 });
      expect(mockRemoteBackend.signMessage.mock.calls[0][1].beforeSign).toBe(beforeSign);
      expect(mockRemoteBackend.signTypedData.mock.calls[0][1].job.beforeSign).toBe(beforeSign);
      expect(mockRemoteBackend.sendTransaction.mock.calls[0][1].beforeSign).toBe(beforeSign);
      expect(beforeSign).not.toHaveBeenCalled();
      // None given, none in the job.
      await (await getSigner(4, { page: PAGE, standing: {} })).signMessage('hello');
      expect(mockRemoteBackend.signMessage.mock.calls[1][1]).not.toHaveProperty('beforeSign');
    });

    test("`onRule` hears the core's `rule` from a phone send's reply, or null", async () => {
      const heard = [];
      mockRemoteBackend.sendTransaction
        .mockResolvedValueOnce({
          hash: '0x' + 'ab'.repeat(32),
          outcome: 'verified',
          job: 'j-1',
          rule: { added: false, reason: 'not_exposed' },
        })
        .mockResolvedValueOnce({ hash: '0x' + 'ab'.repeat(32), outcome: 'unverified', job: 'j-2' });
      const signer = await getSigner(4, { page: PAGE, standing: {}, onRule: (rule) => heard.push(rule) });
      await signer.sendTransaction({ to: TO, chainId: 100 });
      await signer.sendTransaction({ to: TO, chainId: 100 });
      expect(heard).toEqual([{ added: false, reason: 'not_exposed' }, null]);
    });
  });
});

// Review of #799 (round 1): main's own typed data (a Safe owner's SafeTx or
// SafeMessage, an x402 payment) comes with no confirmed hash, and a device
// signs it with ethers' encoder. The core still hashes and checks it first,
// as it does a dApp's, and nothing reaches the device when it refuses.
describe("getSigner: main's own typed data on a device", () => {
  const { vaultBackend } = require('../core/vault-backend');
  const SAFE = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const jsonSafe = (value) =>
    JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? Number(v) : v)));
  const PAYLOADS = {
    // A Safe 1.4.1 SafeTx.
    SafeTx: () =>
      jsonSafe(
        safeTxTypedData(SAFE, {
          to: SAFE,
          value: '1000',
          data: '0x',
          operation: 0,
          safeTxGas: '0',
          baseGas: '0',
          gasPrice: '0',
          gasToken: ZERO,
          refundReceiver: ZERO,
          nonce: 0,
        })
      ),
    // A Safe 1.4.1 SafeMessage.
    SafeMessage: () => safeMessageTypedData(SAFE, '0x' + '22'.repeat(32)),
    // An x402 (EIP-3009) payment authorization, as @x402/evm builds it.
    TransferWithAuthorization: () => ({
      domain: {
        name: 'USD Coin',
        version: '2',
        chainId: 8453,
        verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'TransferWithAuthorization',
      message: {
        from: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
        value: '10000',
        validAfter: '0',
        validBefore: '1900000000',
        nonce: '0x' + '33'.repeat(32),
      },
    }),
  };
  const DEVICES = {
    phone: [
      {
        index: 1000001,
        name: 'My Phone',
        address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        type: 'remote',
      },
      mockRemoteBackend,
    ],
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe.each(Object.keys(DEVICES))('on a %s', (device) => {
    const [record, backend] = DEVICES[device];

    beforeEach(() => {
      mockGetWalletRecord.mockReturnValue(record);
      backend.signTypedData.mockReset();
    });

    test.each(Object.keys(PAYLOADS))(
      '%s: the core hashes it before the device is asked',
      async (primaryType) => {
        const typed = PAYLOADS[primaryType]();
        let hashedFirst;
        backend.signTypedData.mockImplementation(async () => {
          hashedFirst = coreCalls('typed_data.hash').length === 1;
          return '0xsig712';
        });
        await expect((await getSigner(record.index)).signTypedData(typed)).resolves.toBe('0xsig712');
        expect(hashedFirst).toBe(true);
        const [[, hashed]] = coreCalls('typed_data.hash');
        expect(hashed).toEqual({
          domain: typed.domain,
          types: { [primaryType]: typed.types[primaryType] },
          message: typed.message,
        });
        // With the core's hash, for the backend to recover the signature over;
        // a phone's job (main's own: no authorization, no page) carries the
        // data the core hashed, in its form.
        const digest = TypedDataEncoder.hash(
          typed.domain,
          { [primaryType]: typed.types[primaryType] },
          typed.message
        );
        expect(backend.signTypedData).toHaveBeenCalledWith(typed, {
          expectedHash: undefined,
          digest,
          job: device === 'phone' ? { page: null, payload: { typed_data: hashed } } : undefined,
        });
        // Nothing of the vault's: no key, no vault signature.
        expect(coreCalls('sign.typed_data')).toEqual([]);
      }
    );

    test.each(Object.keys(PAYLOADS))(
      '%s: data the core refuses never reaches the device',
      async (primaryType) => {
        jest
          .spyOn(vaultBackend, 'typedDataView')
          .mockRejectedValueOnce(
            Object.assign(new Error('invalid typed data'), { code: 'invalid_argument' })
          );
        await expect(
          (await getSigner(record.index)).signTypedData(PAYLOADS[primaryType]())
        ).rejects.toThrow('invalid typed data');
        expect(backend.signTypedData).not.toHaveBeenCalled();
      }
    );
  });
});

// The caller's last check (`beforeSign`, design 0012: a page's standing
// rule, read again): awaited after every other wait of a signer the core
// doesn't judge, right before the device is asked or the core signs.
describe("getSigner: the caller's last check, right before the signature", () => {
  const { vaultBackend } = require('../core/vault-backend');
  const PAGE = Object.freeze({
    origin: 'https://app.example',
    top_origin: 'https://app.example',
    frame: 1,
    navigation: 2,
    agent: false,
  });
  const TYPED = {
    domain: { name: 'Permit', chainId: 100, verifyingContract: '0x' + '11'.repeat(20) },
    types: { Permit: [{ name: 'value', type: 'uint256' }] },
    primaryType: 'Permit',
    message: { value: '1' },
  };
  const HASH = TypedDataEncoder.hash(TYPED.domain, TYPED.types, TYPED.message);
  const TX = {
    to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    value: '0',
    data: '0x095ea7b3',
    gasLimit: '50000',
    gasPrice: '7',
    nonce: 1,
    chainId: 100,
    type: 0,
  };
  const DEVICES = {
    phone: [
      {
        index: 1000001,
        name: 'My Phone',
        address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        type: 'remote',
      },
      mockRemoteBackend,
    ],
  };
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  // A phone's backend hands the caller's check to the bridge, which awaits
  // it once the core opened the job, right before the relay
  // (`remote/bridge.js` `beforeRelay`, tested there); this one does it as
  // the bridge does, so the order seen here is the signer's. A phone has no
  // raw signing (`remote/signer.js`).
  beforeEach(() => {
    mockCreateRemoteBackend.mockClear();
    mockCreateRemoteBackend.mockImplementation(() => {
      const relayed =
        (method, jobOf) =>
        async (...args) => {
          const job = jobOf(args);
          if (job?.beforeSign) await job.beforeSign();
          return mockRemoteBackend[method](...args);
        };
      return {
        getAddress: mockRemoteBackend.getAddress,
        signTransaction: async () => {
          throw Object.assign(new Error('unsupported'), { code: 'REMOTE_UNSUPPORTED' });
        },
        signMessage: relayed('signMessage', (args) => args[1]),
        signTypedData: relayed('signTypedData', (args) => args[1]?.job),
        sendTransaction: relayed('sendTransaction', (args) => args[1]),
      };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockCreateRemoteBackend.mockImplementation(() => mockRemoteBackend);
  });

  describe.each(Object.keys(DEVICES))('on a %s', (device) => {
    const [record, backend] = DEVICES[device];
    let order;
    let refusal;
    const beforeSign = jest.fn(async () => {
      order.push('check');
      if (refusal) throw refusal;
    });
    const authorized = () => ({ page: PAGE, standing: {}, chainId: 100, beforeSign });

    beforeEach(() => {
      order = [];
      refusal = null;
      beforeSign.mockClear();
      mockGetWalletRecord.mockReturnValue(record);
      for (const method of ['signTransaction', 'signMessage', 'signTypedData', 'sendTransaction']) {
        backend[method]?.mockReset().mockImplementation(async () => {
          order.push(method);
          return '0xsig';
        });
      }
    });

    test("typed data: the check waits for the core's hash and is the last step before the device", async () => {
      const hashed = deferred();
      const real = vaultBackend.typedDataView.bind(vaultBackend);
      jest.spyOn(vaultBackend, 'typedDataView').mockImplementationOnce(async (data, options) => {
        order.push('hash');
        await hashed.promise;
        return real(data, options);
      });
      const signing = (await getSigner(record.index, authorized())).signTypedData(TYPED, {
        expectedHash: HASH,
      });
      await tick();
      expect(beforeSign).not.toHaveBeenCalled();
      expect(backend.signTypedData).not.toHaveBeenCalled();
      hashed.resolve();
      await expect(signing).resolves.toBe('0xsig');
      expect(order).toEqual(['hash', 'check', 'signTypedData']);
    });

    test("typed data: a check that refuses after the hash: the device is never asked, the refusal is the caller's", async () => {
      refusal = Object.assign(new Error('rule gone'), { code: 'STANDING_WITHDRAWN' });
      await expect(
        (await getSigner(record.index, authorized())).signTypedData(TYPED, { expectedHash: HASH })
      ).rejects.toBe(refusal);
      expect(backend.signTypedData).not.toHaveBeenCalled();
    });

    test('typed data that changed after its confirmation fails before the check', async () => {
      await expect(
        (await getSigner(record.index, authorized())).signTypedData(TYPED, {
          expectedHash: '0x' + '00'.repeat(32),
        })
      ).rejects.toThrow('The typed data changed after it was confirmed');
      expect(beforeSign).not.toHaveBeenCalled();
      expect(backend.signTypedData).not.toHaveBeenCalled();
    });

    test("a message, a transaction and a phone's send: the check right before the device, and its refusal stops it", async () => {
      const signer = await getSigner(record.index, authorized());
      // A phone signs no raw transaction: refused before any check.
      const signTransaction = () =>
        device === 'phone'
          ? expect(signer.signTransaction(TX)).rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' })
          : signer.signTransaction(TX);
      await signer.signMessage('hello');
      await signTransaction();
      if (signer.sendTransaction) await signer.sendTransaction(TX);
      expect(order).toEqual([
        'check',
        'signMessage',
        ...(device === 'phone' ? [] : ['check', 'signTransaction']),
        ...(signer.sendTransaction ? ['check', 'sendTransaction'] : []),
      ]);
      refusal = new Error('custody');
      order = [];
      await expect(signer.signMessage('hello')).rejects.toBe(refusal);
      if (device === 'phone') await signTransaction();
      else await expect(signer.signTransaction(TX)).rejects.toBe(refusal);
      if (signer.sendTransaction) await expect(signer.sendTransaction(TX)).rejects.toBe(refusal);
      expect(order.filter((step) => step !== 'check')).toEqual([]);
    });
  });

  // Codex on #1246: a token minted on the Agent's decision (design 0012;
  // from APB-5 the core's, on the sheet's approve) is spent under the
  // PageContext main read as the signer was built; main reads custody again
  // as the signer's last step, after the signer's own waits, on any
  // account, the vault's included (A7-6).
  describe("the Agent's token, which the core spends under the PageContext main read as the signer was built", () => {
    const AGENT = Object.freeze({ ...PAGE, agent: true });
    const handle = 'd'.repeat(64);
    const SEND = {
      to: TX.to,
      value: TX.value,
      data: TX.data,
      gasLimit: TX.gasLimit,
      gasPrice: TX.gasPrice,
      chainId: 100,
      origin: AGENT.origin,
    };
    const mint = (kind, index, payload, options) =>
      mintPageToken(kind, index, payload, { handle, context: AGENT }, options);
    const approvals = () => mockCore.approvals;
    const count = (method) => approvals().calls.filter((call) => call.method === method).length;

    beforeEach(() => {
      require('./signing-confirmation')._reset();
      mockCore.approvals?.reset();
    });

    test.each([
      [
        'a message',
        'sign-message',
        'hello',
        {},
        (signer) => signer.signMessage('hello'),
        'sign.message',
      ],
      [
        'typed data',
        'sign-typed-data',
        TYPED,
        { chainId: 100 },
        (signer, minted) => signer.signTypedData(TYPED, { expectedHash: minted.hash }),
        'sign.typed_data',
      ],
      [
        'a send',
        'dapp-send',
        SEND,
        {},
        (signer) => signer.signTransaction({ ...TX, from: testWallet.address }),
        'sign.transaction',
      ],
    ])(
      'on a vault, %s: the check after the address, right before the core signs; a refusal there: the core never asked, the token unspent',
      async (_label, kind, payload, options, sign, method) => {
        mockCore.calls = [];
        const order = [];
        const beforeSign = jest.fn(async () => {
          order.push(['check', coreCalls('keys.addresses').length, coreCalls(method).length]);
        });
        const minted = await mint(kind, 0, payload, options);
        await sign(await getSigner(0, { confirmation: { ...minted, page: AGENT }, beforeSign }), minted);
        // The address resolved (with the vault gate's answer: no address
        // lookup of its own), the core not yet asked, when the check ran.
        expect(order).toEqual([['check', 0, 0]]);
        expect(coreCalls(method)).toHaveLength(1);
        expect(approvals().outstanding()).toBe(0);
        const refusal = new Error('Signing was not confirmed: the Agent no longer holds this tab');
        const again = await mint(kind, 0, payload, options);
        await expect(
          sign(
            await getSigner(0, {
              confirmation: { ...again, page: AGENT },
              beforeSign: async () => {
                throw refusal;
              },
            }),
            again
          )
        ).rejects.toBe(refusal);
        expect(coreCalls(method)).toHaveLength(1);
        // Never presented: the caller burns it.
        expect(approvals().outstanding()).toBe(1);
      }
    );

    // Design 0012, PHN-2: a phone's token goes to the core's job, which
    // spends it as it opens the job; main spends nothing. The check is the
    // job's, run by the bridge after the core opened it, right before the
    // relay.
    test("on a phone: the token goes to the core's job under the Agent's PageContext, main spends nothing, and the check is right before the relay", async () => {
      const [record] = DEVICES.phone;
      mockGetWalletRecord.mockReturnValue(record);
      const order = [];
      let refusal = null;
      const beforeSign = jest.fn(async () => {
        order.push(['check', count('approval.spend')]);
        if (refusal) throw refusal;
      });
      for (const method of ['signMessage', 'signTypedData', 'sendTransaction']) {
        mockRemoteBackend[method].mockReset().mockImplementation(async () => {
          order.push([method]);
          return method === 'sendTransaction'
            ? { hash: '0x' + 'ab'.repeat(32), outcome: 'verified', job: 'j-1' }
            : '0xsig';
        });
      }
      const typed = await mint('sign-typed-data', record.index, TYPED, { chainId: 100 });
      await (await getSigner(record.index, {
        confirmation: { ...typed, page: AGENT },
        beforeSign,
      })).signTypedData(TYPED, { expectedHash: typed.hash });
      const message = await mint('sign-message', record.index, 'hello');
      await (await getSigner(record.index, {
        confirmation: { ...message, page: AGENT },
        beforeSign,
      })).signMessage('hello');
      const send = await mint('dapp-send', record.index, SEND, { phone: true });
      await (await getSigner(record.index, {
        confirmation: { ...send, page: AGENT },
        beforeSign,
      })).sendTransaction(TX);
      expect(order).toEqual([
        ['check', 0],
        ['signTypedData'],
        ['check', 0],
        ['signMessage'],
        ['check', 0],
        ['sendTransaction'],
      ]);
      expect(mockRemoteBackend.signTypedData.mock.calls[0][1].job).toMatchObject({
        authorization: { token: typed.token, handle },
        page: AGENT,
      });
      expect(mockRemoteBackend.signMessage.mock.calls[0][1]).toMatchObject({
        authorization: { token: message.token, handle },
        page: AGENT,
      });
      expect(mockRemoteBackend.sendTransaction.mock.calls[0][1]).toMatchObject({
        authorization: { token: send.token, kind: 'dapp-send', handle },
        page: AGENT,
        payload: { tx: send.payload.tx },
      });
      refusal = new Error('Signing was not confirmed: the Agent no longer holds this tab');
      order.length = 0;
      const refusedSend = await mint('dapp-send', record.index, SEND, { phone: true });
      await expect(
        (await getSigner(record.index, {
          confirmation: { ...refusedSend, page: AGENT },
          beforeSign,
        })).sendTransaction(TX)
      ).rejects.toBe(refusal);
      expect(order).toEqual([['check', 0]]);
      expect(count('approval.spend')).toBe(0);
    });
  });

  test("a vault's own signature (no authorization, as a Safe owner's): the check after the core's hash, right before the core signs", async () => {
    const order = [];
    let refusal = null;
    const beforeSign = jest.fn(async () => {
      order.push([
        'check',
        coreCalls('typed_data.hash').length,
        coreCalls('sign.typed_data').length,
      ]);
      if (refusal) throw refusal;
    });
    const signer = await getSigner(0, { beforeSign });
    const signature = await signer.signTypedData(TYPED);
    expect(verifyTypedData(TYPED.domain, TYPED.types, TYPED.message, signature)).toBe(
      testWallet.address
    );
    // Hashed by the core, not yet signed, when the check ran.
    expect(order).toEqual([['check', 1, 0]]);
    expect(coreCalls('sign.typed_data')).toHaveLength(1);
    refusal = Object.assign(new Error('rule gone'), { code: 'STANDING_WITHDRAWN' });
    await expect(signer.signTypedData(TYPED)).rejects.toBe(refusal);
    await expect(signer.signMessage('hello')).rejects.toBe(refusal);
    await expect(signer.signTransaction({ ...TX, from: testWallet.address })).rejects.toBe(refusal);
    expect(coreCalls('sign.typed_data')).toHaveLength(1);
    expect(coreCalls('sign.message')).toEqual([]);
    expect(coreCalls('sign.transaction')).toEqual([]);
  });

  test("a standing rule's vault signature: the check after the address, right before the core signs", async () => {
    mockCore.approvals?.reset();
    mockCore.approvals.setStanding(() => ({ covered: true }));
    const order = [];
    const beforeSign = jest.fn(async () => {
      order.push([
        'check',
        coreCalls('keys.addresses').length,
        coreCalls('sign.typed_data').length,
      ]);
    });
    await (await getSigner(0, { page: PAGE, standing: {}, chainId: 100, beforeSign })).signTypedData(
      TYPED,
      { expectedHash: HASH }
    );
    expect(order).toEqual([['check', 0, 0]]);
    expect(coreCalls('sign.typed_data')).toHaveLength(1);
    // A refusal there: the core is never asked to sign.
    const refusal = new Error('custody');
    await expect(
      (await getSigner(0, {
        page: PAGE,
        standing: { paused: false },
        beforeSign: async () => {
          throw refusal;
        },
      })).signTransaction({
        ...TX,
        from: testWallet.address,
      })
    ).rejects.toBe(refusal);
    expect(coreCalls('sign.transaction')).toEqual([]);
  });
});

describe('personal_sign input validation (every backend)', () => {
  const INVALID = [
    ['empty text', ''],
    ['empty hex', '0x'],
    ['odd-length hex', '0xabc'],
    ['non-hex characters', '0xdeadZZbeef'],
    ['no hex digits', '0xhello'],
  ];

  test.each(INVALID)('the vault backend refuses %s before the core is asked', async (_label, message) => {
    mockGetWalletRecord.mockReturnValue({ index: 0, type: 'mnemonic' });
    await expect((await getSigner(0)).signMessage(message)).rejects.toMatchObject({
      code: -32602,
      message: expect.stringMatching(/Empty messages cannot be signed|Invalid hex message/),
    });
    expect(mockCore.calls).toEqual([]);
  });

  test.each(INVALID)(
    'the remote backend refuses %s before the phone call',
    async (_label, message) => {
      mockRemoteBackend.signMessage.mockReset();
      mockGetWalletRecord.mockReturnValue({ index: 4, type: 'remote', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' });
      await expect((await getSigner(4)).signMessage(message)).rejects.toThrow(
        /Empty messages cannot be signed|Invalid hex message/
      );
      expect(mockRemoteBackend.signMessage).not.toHaveBeenCalled();
    }
  );

  test('valid hex and plain text still reach the backend unchanged', async () => {
    await expect((await getSigner(0)).signMessage('0xdeadbeef')).resolves.toMatch(/^0x/);
    await expect((await getSigner(0)).signMessage('hello freedom')).resolves.toMatch(/^0x/);
  });
});

// freedom-browser #1566, option B: the signer is the core's answer for the
// index, never main's reading of vault-meta.json. Each answer that isn't an
// account the core signs as refuses before a backend is built, so nothing
// reaches a key, a device or a phone.
describe('getSigner: the account the core answers', () => {
  const { metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');
  const PHONE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const LEDGER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';

  beforeEach(() => {
    mockCreateRemoteBackend.mockClear();
    mockCore.calls.length = 0;
  });

  test.each([
    ['two records at the index', () => (mockAccounts.meta = metaOf([{ index: 3, name: 'One' }, { index: 3, name: 'Phone', type: 'remote', address: PHONE }])), { code: 'ACCOUNT_AMBIGUOUS' }],
    ['a device account gone', () => (mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }])), { code: 'ACCOUNT_ABSENT' }, 1000003],
    ['a path the vault refuses', () => (mockAccounts.meta = metaOf([{ index: 3, path: 7 }])), { code: 'ACCOUNT_REFUSED', message: expect.stringMatching(/derivation path/) }],
    ['a Ledger record no Ledger signs with', () => (mockAccounts.meta = metaOf([{ index: 3, type: 'ledger', address: LEDGER, path: 'nope' }])), { code: 'ACCOUNT_REFUSED', message: expect.stringMatching(/Ledger/) }],
    ['a phone record with no address', () => (mockAccounts.meta = metaOf([{ index: 3, type: 'remote', address: [PHONE] }])), { code: 'ACCOUNT_REFUSED' }],
    ['a type the core does not know', () => (mockAccounts.meta = metaOf([{ index: 3, type: 'hsm', address: PHONE }])), { code: 'ACCOUNT_REFUSED' }],
    ["accounts the core can't read", () => (mockAccounts.fail = 'storage'), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['a file the core set aside', () => (mockAccounts.meta = SET_ASIDE), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['the metadata not handed over yet', () => (mockAccounts.fail = 'not_moved'), { code: 'not_moved' }],
  ])('%s: refused, no backend built', async (_label, arrange, refusal, index = 3) => {
    arrange();
    await expect(getSigner(index)).rejects.toMatchObject(refusal);
    expect(mockCreateRemoteBackend).not.toHaveBeenCalled();
    expect(mockCore.calls.filter(([method]) => method.startsWith('sign.') || method === 'keys.addresses')).toEqual([]);
  });

  test("a vault account the lock alone stops goes on; the core's refusal comes with the signature", async () => {
    mockAccounts.meta = metaOf([{ index: 3, name: 'Spare' }]);
    mockIdentity.isUnlocked.mockReturnValue(false);
    const signer = await getSigner(3);
    await expect(signer.signMessage('hi')).rejects.toThrow(/locked/i);
  });

  test("a phone's backend gets the address its record holds as the core reads it", async () => {
    mockAccounts.meta = metaOf([{ index: 3, name: 'Phone', type: 'remote', address: PHONE.slice(2).toLowerCase() }]);
    mockGetWalletRecord.mockReturnValue({ index: 3, name: 'Phone', type: 'remote', address: PHONE.slice(2).toLowerCase() });
    await getSigner(3);
    expect(mockCreateRemoteBackend).toHaveBeenCalledWith(expect.objectContaining({ index: 3, type: 'remote', address: PHONE }), expect.anything());
  });
});

// freedom-core #702: the account the user approved (`expect`) goes on with
// every signature a signer asks of the core, a phone's job included; the
// core takes it from freedom-cored 0.48.0 (core/vault-backend.js).
describe('getSigner: the approved account goes on as `expect`', () => {
  const approvedAccount = { address: testWallet.address, kind: 'vault' };

  test("a vault's every signature", async () => {
    const { vaultBackend } = require('../core/vault-backend');
    const spies = ['transaction', 'message', 'typedData'].map((method) => jest.spyOn(vaultBackend.sign, method));
    try {
      const signer = await getSigner(0, { expect: approvedAccount });
      await signer.signMessage('hello');
      await signer.signTransaction({ chainId: 1, gasLimit: 21000, gasPrice: 1, type: 0, nonce: 0 });
      const typed = { domain: { name: 'D', chainId: 1 }, types: { M: [{ name: 'v', type: 'uint8' }] }, primaryType: 'M', message: { v: 1 } };
      await signer.signTypedData(typed, { expectedHash: TypedDataEncoder.hash(typed.domain, { M: typed.types.M }, typed.message) });
      for (const spy of spies) {
        expect(spy).toHaveBeenCalled();
        expect(spy.mock.calls.at(-1).at(-1)).toMatchObject({ expect: approvedAccount });
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("a phone's job", async () => {
    mockGetWalletRecord.mockReturnValue({ index: 4, name: 'My Phone', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', type: 'remote' });
    mockRemoteBackend.signMessage.mockReset().mockResolvedValue('0xsig');
    const phone = { address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', kind: 'phone' };
    const signer = await getSigner(4, { expect: phone });
    await signer.signMessage('hello');
    expect(mockRemoteBackend.signMessage.mock.calls.at(-1)[1]).toMatchObject({ expect: phone });
  });
});

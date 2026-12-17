/**
 * Tests for unified key derivation
 */

const {
  createMnemonic,
  isValidMnemonic,
  deriveAllKeys,
  deriveEthereumKey,
  deriveEd25519Key,
  derivePublisherKey,
  deriveUserWallet,
  deriveWalletAtPath,
  normalizeWalletPath,
  isReservedWalletPath,
  siteEncryptionKeyPath,
  deriveSiteEncryptionKey,
  sitePublisherKeyPath,
  deriveSitePublisherKey,
  getSeed,
  PATHS,
} = require('./derivation');
const { Mnemonic } = require('ethers');

// Well-known test mnemonic (DO NOT use in production!)
// This is the standard "abandon" test vector used across the ecosystem
const TEST_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// 24-word version
const TEST_MNEMONIC_24 =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

describe('derivation', () => {
  describe('createMnemonic', () => {
    test('generates 24-word mnemonic by default (256 bits)', () => {
      const mnemonic = createMnemonic();
      const words = mnemonic.split(' ');
      expect(words.length).toBe(24);
      expect(isValidMnemonic(mnemonic)).toBe(true);
    });

    test('generates 12-word mnemonic with 128 bits', () => {
      const mnemonic = createMnemonic(128);
      const words = mnemonic.split(' ');
      expect(words.length).toBe(12);
      expect(isValidMnemonic(mnemonic)).toBe(true);
    });

    test('generates different mnemonics each time', () => {
      const m1 = createMnemonic();
      const m2 = createMnemonic();
      expect(m1).not.toBe(m2);
    });
  });

  describe('isValidMnemonic', () => {
    test('accepts valid 12-word mnemonic', () => {
      expect(isValidMnemonic(TEST_MNEMONIC)).toBe(true);
    });

    test('accepts valid 24-word mnemonic', () => {
      expect(isValidMnemonic(TEST_MNEMONIC_24)).toBe(true);
    });

    test('rejects invalid mnemonic', () => {
      expect(isValidMnemonic('invalid mnemonic words here')).toBe(false);
    });

    test('rejects empty input', () => {
      expect(isValidMnemonic('')).toBe(false);
      expect(isValidMnemonic(null)).toBe(false);
      expect(isValidMnemonic(undefined)).toBe(false);
    });

    test('rejects wrong word count', () => {
      expect(isValidMnemonic('abandon abandon abandon')).toBe(false);
    });
  });

  describe('deriveEthereumKey', () => {
    test('derives user wallet at standard BIP-44 path', () => {
      const key = deriveEthereumKey(TEST_MNEMONIC, PATHS.USER_WALLET);

      expect(key.path).toBe(PATHS.USER_WALLET);
      expect(key.privateKey).toMatch(/^0x[a-fA-F0-9]{64}$/);
      expect(key.publicKey).toMatch(/^0x[a-fA-F0-9]+$/);
      expect(key.address).toMatch(/^0x[a-fA-F0-9]{40}$/);
    });

    test('derives Bee wallet at account index 1', () => {
      const key = deriveEthereumKey(TEST_MNEMONIC, PATHS.BEE_WALLET);

      expect(key.path).toBe(PATHS.BEE_WALLET);
      expect(key.address).toMatch(/^0x[a-fA-F0-9]{40}$/);
    });

    test('user and Bee wallets have different addresses', () => {
      const userKey = deriveEthereumKey(TEST_MNEMONIC, PATHS.USER_WALLET);
      const beeKey = deriveEthereumKey(TEST_MNEMONIC, PATHS.BEE_WALLET);

      expect(userKey.address).not.toBe(beeKey.address);
      expect(userKey.privateKey).not.toBe(beeKey.privateKey);
    });

    test('is deterministic - same mnemonic gives same keys', () => {
      const key1 = deriveEthereumKey(TEST_MNEMONIC, PATHS.USER_WALLET);
      const key2 = deriveEthereumKey(TEST_MNEMONIC, PATHS.USER_WALLET);

      expect(key1.privateKey).toBe(key2.privateKey);
      expect(key1.address).toBe(key2.address);
    });

    // Known test vector: "abandon...about" at m/44'/60'/0'/0/0
    // This is a well-documented value
    test('matches known test vector for user wallet', () => {
      const key = deriveEthereumKey(TEST_MNEMONIC, PATHS.USER_WALLET);

      // Standard Ethereum derivation for this mnemonic
      // Verified against ethers.js and other implementations
      expect(key.address.toLowerCase()).toBe('0x9858effd232b4033e47d90003d41ec34ecaeda94');
    });
  });

  describe('deriveEd25519Key', () => {
    let seed;

    beforeAll(() => {
      seed = getSeed(TEST_MNEMONIC);
    });

    test('derives Radicle key at SLIP-0010 path', () => {
      const key = deriveEd25519Key(seed, PATHS.RADICLE);

      expect(key.path).toBe(PATHS.RADICLE);
      expect(key.privateKey).toBeInstanceOf(Uint8Array);
      expect(key.publicKey).toBeInstanceOf(Uint8Array);
      expect(key.privateKey.length).toBe(32);
      expect(key.publicKey.length).toBe(32);
    });

    test('derives IPFS key at SLIP-0010 path', () => {
      const key = deriveEd25519Key(seed, PATHS.IPFS);

      expect(key.path).toBe(PATHS.IPFS);
      expect(key.privateKey.length).toBe(32);
      expect(key.publicKey.length).toBe(32);
    });

    test('Radicle and IPFS keys are different', () => {
      const radicleKey = deriveEd25519Key(seed, PATHS.RADICLE);
      const ipfsKey = deriveEd25519Key(seed, PATHS.IPFS);

      // Convert to hex for comparison
      const radiclePrivHex = Buffer.from(radicleKey.privateKey).toString('hex');
      const ipfsPrivHex = Buffer.from(ipfsKey.privateKey).toString('hex');

      expect(radiclePrivHex).not.toBe(ipfsPrivHex);
    });

    test('matches the SLIP-0010 Ed25519 test vector 1', () => {
      const vectorSeed = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
      const key = deriveEd25519Key(vectorSeed, "m/0'/1'/2'/2'/1000000000'");

      expect(Buffer.from(key.privateKey).toString('hex')).toBe(
        '8f94d394a8e8fd6b1bc2f3f49f5c47e385281d5c17e65324b0f62483e37e8793'
      );
      expect(Buffer.from(key.publicKey).toString('hex')).toBe(
        '3c24da049451555d51a7014a37337aa4e12d41e485abccfa46b47dfb2af54b7a'
      );
    });

    // Pinned so a library bump that moved existing users' Radicle or IPFS
    // identities fails here rather than in their nodes.
    test('derives the pinned Radicle and IPFS keys', () => {
      const hex = (path) => {
        const key = deriveEd25519Key(seed, path);
        return [Buffer.from(key.privateKey).toString('hex'), Buffer.from(key.publicKey).toString('hex')];
      };

      expect(hex(PATHS.RADICLE)).toEqual([
        'b262e62fc6a558fd045ca68dd7000e30a135f678bc0816935e13ebe6a97e14bd',
        '1fbc19d1e386f9969c5e7925d71ce5b332b399ee632b17f4743a3248823e248b',
      ]);
      expect(hex(PATHS.IPFS)).toEqual([
        '6d7c32198dff963096b93296acb383c9b4f2bd85a4e52c123bfee1e5cd00c749',
        '91237ad5959a25e025487deebe7bbae444e5ac2dfcd6fd10442d43dd87ef5647',
      ]);
    });

    test('is deterministic - same seed gives same keys', () => {
      const key1 = deriveEd25519Key(seed, PATHS.RADICLE);
      const key2 = deriveEd25519Key(seed, PATHS.RADICLE);

      const hex1 = Buffer.from(key1.privateKey).toString('hex');
      const hex2 = Buffer.from(key2.privateKey).toString('hex');

      expect(hex1).toBe(hex2);
    });
  });

  describe('deriveAllKeys', () => {
    test('derives all keys from mnemonic', () => {
      const keys = deriveAllKeys(TEST_MNEMONIC);

      expect(keys.userWallet).toBeDefined();
      expect(keys.beeWallet).toBeDefined();
      expect(keys.radicleKey).toBeDefined();
      expect(keys.ipfsKey).toBeDefined();
    });

    test('all keys have correct structure', () => {
      const keys = deriveAllKeys(TEST_MNEMONIC);

      // Ethereum keys
      expect(keys.userWallet.address).toMatch(/^0x/);
      expect(keys.beeWallet.address).toMatch(/^0x/);

      // Ed25519 keys
      expect(keys.radicleKey.privateKey.length).toBe(32);
      expect(keys.ipfsKey.privateKey.length).toBe(32);
    });

    test('throws on invalid mnemonic', () => {
      expect(() => deriveAllKeys('invalid mnemonic')).toThrow('Invalid mnemonic');
    });

    test('is fully deterministic', () => {
      const keys1 = deriveAllKeys(TEST_MNEMONIC);
      const keys2 = deriveAllKeys(TEST_MNEMONIC);

      expect(keys1.userWallet.address).toBe(keys2.userWallet.address);
      expect(keys1.beeWallet.address).toBe(keys2.beeWallet.address);

      const rad1 = Buffer.from(keys1.radicleKey.publicKey).toString('hex');
      const rad2 = Buffer.from(keys2.radicleKey.publicKey).toString('hex');
      expect(rad1).toBe(rad2);
    });
  });

  describe('derivePublisherKey', () => {
    test('derives valid Ethereum key at dedicated path', () => {
      const key = derivePublisherKey(TEST_MNEMONIC, 0);
      expect(key.privateKey).toMatch(/^0x[0-9a-f]{64}$/i);
      expect(key.address).toMatch(/^0x[0-9A-Fa-f]{40}$/);
      expect(key.path).toBe(`${PATHS.SWARM_PUBLISHER}/0'/0/0`);
      expect(key.originIndex).toBe(0);
    });

    test('different indices produce different keys', () => {
      const key0 = derivePublisherKey(TEST_MNEMONIC, 0);
      const key1 = derivePublisherKey(TEST_MNEMONIC, 1);
      const key2 = derivePublisherKey(TEST_MNEMONIC, 2);
      expect(key0.address).not.toBe(key1.address);
      expect(key1.address).not.toBe(key2.address);
      expect(key0.privateKey).not.toBe(key1.privateKey);
    });

    test('same index is deterministic', () => {
      const key1 = derivePublisherKey(TEST_MNEMONIC, 0);
      const key2 = derivePublisherKey(TEST_MNEMONIC, 0);
      expect(key1.address).toBe(key2.address);
      expect(key1.privateKey).toBe(key2.privateKey);
    });

    test('publisher keys are separate from user and Bee wallets', () => {
      const keys = deriveAllKeys(TEST_MNEMONIC);
      const pub0 = derivePublisherKey(TEST_MNEMONIC, 0);
      const pub1 = derivePublisherKey(TEST_MNEMONIC, 1);
      expect(pub0.address).not.toBe(keys.userWallet.address);
      expect(pub0.address).not.toBe(keys.beeWallet.address);
      expect(pub1.address).not.toBe(keys.userWallet.address);
      expect(pub1.address).not.toBe(keys.beeWallet.address);
    });

    test('throws on invalid mnemonic', () => {
      expect(() => derivePublisherKey('invalid', 0)).toThrow('Invalid mnemonic');
    });

    test('throws on negative index', () => {
      expect(() => derivePublisherKey(TEST_MNEMONIC, -1)).toThrow('non-negative integer');
    });

    test('throws on non-integer index', () => {
      expect(() => derivePublisherKey(TEST_MNEMONIC, 1.5)).toThrow('non-negative integer');
    });

    test('PATHS.SWARM_PUBLISHER is the expected base path', () => {
      expect(PATHS.SWARM_PUBLISHER).toBe("m/44'/73406'");
      expect(PATHS.SWARM_ENCRYPTION).toBe("m/44'/73407'");
    });
  });

  describe('deriveSitePublisherKey (#1155)', () => {
    // Pinned, and the Swarm provider SWIP's test vectors: a site's publisher
    // key owns its feeds, so it must never change. If this fails, the
    // derivation changed.
    test('derives the pinned keys for a site', () => {
      const first = deriveSitePublisherKey(TEST_MNEMONIC, 'myapp.eth', 0);
      expect(first.path).toBe("m/44'/73406'/407696474'/1227618452'/2121415264'/0'");
      expect(first.address).toBe('0x503f3954CD2F37dc3d30C870BB0bfCAcEbe280e1');
      const second = deriveSitePublisherKey(TEST_MNEMONIC, 'myapp.eth', 1);
      expect(second.path).toBe("m/44'/73406'/407696474'/1227618452'/2121415264'/1'");
      expect(second.address).toBe('0x2aF0A2C773114575eDd623248B01dc3392faB4F1');
    });

    test('differs by site and number, and from the counter-numbered and encryption keys', () => {
      const key = deriveSitePublisherKey(TEST_MNEMONIC, 'myapp.eth', 0);
      const others = [
        deriveSitePublisherKey(TEST_MNEMONIC, 'other.eth', 0),
        deriveSitePublisherKey(TEST_MNEMONIC, 'myapp.eth', 1),
        derivePublisherKey(TEST_MNEMONIC, 0),
        deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth'),
      ];
      for (const other of others) {
        expect(key.privateKey).not.toBe(other.privateKey);
      }
    });

    test('a site\'s path is under the publisher namespace, six levels, all hardened', () => {
      expect(sitePublisherKeyPath('https://app.example.com', 7)).toMatch(
        /^m\/44'\/73406'\/\d+'\/\d+'\/\d+'\/7'$/
      );
    });

    test('throws on an invalid mnemonic, site or number', () => {
      expect(() => deriveSitePublisherKey('invalid', 'myapp.eth', 0)).toThrow('Invalid mnemonic');
      expect(() => sitePublisherKeyPath('', 0)).toThrow('non-empty string');
      for (const index of [-1, 1.5, 2 ** 31, '0', null]) {
        expect(() => sitePublisherKeyPath('myapp.eth', index)).toThrow('Site key index');
      }
    });
  });

  describe('deriveSiteEncryptionKey (#991)', () => {
    // Pinned: a site's key must never change, or everything encrypted to it
    // becomes unreadable. If this fails, the derivation changed.
    test('derives the pinned key for a site', () => {
      const key = deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth');
      expect(key.path).toBe("m/44'/73407'/1359753964'/1747624480'/1277407076'");
      expect(key.publicKey).toBe(
        '0x035d600fe9b13fb91f71e00fb423c133ab67e809999712b67149bc86287d271d7e'
      );
      expect(key.privateKey).toMatch(/^0x[0-9a-f]{64}$/);
    });

    test('the path is three hardened indexes under the encryption namespace', () => {
      const path = siteEncryptionKeyPath('https://app.example.com');
      const match = path.match(/^m\/44'\/73407'\/(\d+)'\/(\d+)'\/(\d+)'$/);
      expect(match).not.toBeNull();
      for (const index of match.slice(1).map(Number)) {
        expect(index).toBeLessThan(2 ** 31);
      }
    });

    test('is the same for a site every time, and differs between sites', () => {
      const a = deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth');
      expect(deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth').privateKey).toBe(a.privateKey);
      for (const site of ['myapp.eth.', 'other.eth', 'https://myapp.eth', 'bzz://' + 'a'.repeat(64)]) {
        expect(deriveSiteEncryptionKey(TEST_MNEMONIC, site).privateKey).not.toBe(a.privateKey);
      }
      expect(deriveSiteEncryptionKey(TEST_MNEMONIC_24, 'myapp.eth').privateKey).not.toBe(a.privateKey);
    });

    test('is separate from the wallets and the publisher keys', () => {
      const keys = deriveAllKeys(TEST_MNEMONIC);
      const key = deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth');
      const others = [keys.userWallet, keys.beeWallet, derivePublisherKey(TEST_MNEMONIC, 0)];
      for (const other of others) {
        expect(key.privateKey).not.toBe(other.privateKey);
      }
    });

    test('throws on an invalid mnemonic or an empty site', () => {
      expect(() => deriveSiteEncryptionKey('invalid', 'myapp.eth')).toThrow('Invalid mnemonic');
      expect(() => deriveSiteEncryptionKey(TEST_MNEMONIC, '')).toThrow('non-empty string');
      expect(() => siteEncryptionKeyPath(null)).toThrow('non-empty string');
    });
  });

  describe('getSeed', () => {
    test('returns 64-byte seed', () => {
      const seed = getSeed(TEST_MNEMONIC);
      expect(seed).toBeInstanceOf(Uint8Array);
      expect(seed.length).toBe(64);
    });

    test('is deterministic', () => {
      const seed1 = getSeed(TEST_MNEMONIC);
      const seed2 = getSeed(TEST_MNEMONIC);
      expect(Buffer.from(seed1).toString('hex')).toBe(Buffer.from(seed2).toString('hex'));
    });

    test('throws on invalid mnemonic', () => {
      expect(() => getSeed('invalid')).toThrow('Invalid mnemonic');
    });
  });

  describe('normalizeWalletPath', () => {
    test.each([
      ["m/44'/60'/0'/0/2", "m/44'/60'/0'/0/2"],
      ["44'/60'/0'/0/2", "m/44'/60'/0'/0/2"],
      ["  m/44'/60'/0'/2  ", "m/44'/60'/0'/2"],
      ["m/044'/060'/00'/0/02", "m/44'/60'/0'/0/2"],
      ['m/0', 'm/0'],
      ["m/2147483647'", "m/2147483647'"],
    ])('%s becomes %s', (input, expected) => {
      expect(normalizeWalletPath(input)).toBe(expected);
    });

    test.each([
      [''],
      ['m'],
      ['m/'],
      ['/44'],
      ['m//44'],
      ['m/44/'],
      ['m/-1'],
      ["m/44''"],
      ['m/44h'],
      ['m/1.5'],
      ['m/0x10'],
      ['n/44'],
      ['m/2147483648'],
      ['m/00000000000000000044'],
      ['m/1/2/3/4/5/6/7/8/9/10/11'],
      [null],
      [44],
    ])('rejects %j', (input) => {
      expect(() => normalizeWalletPath(input)).toThrow('Enter a path like');
    });
  });

  describe('deriveWalletAtPath', () => {
    // Hardhat's default seed: its published accounts are MetaMask's scheme,
    // so these pin the preset against addresses nothing here computed.
    const HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk';

    test.each([
      [0, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'],
      [2, '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'],
      [3, '0x90F79bf6EB2c4f870365E785982E1f101E93b906'],
    ])('reaches MetaMask account index %i', (index, address) => {
      const wallet = deriveWalletAtPath(HARDHAT_MNEMONIC, `m/44'/60'/0'/0/${index}`);
      expect(wallet.address).toBe(address);
    });

    test("matches Freedom's own scheme at the same path", () => {
      expect(deriveWalletAtPath(HARDHAT_MNEMONIC, "m/44'/60'/4'/0/0").address).toBe(
        deriveUserWallet(HARDHAT_MNEMONIC, 4).address
      );
    });

    test('returns the canonical path and the key', () => {
      const wallet = deriveWalletAtPath(HARDHAT_MNEMONIC, "044'/60'/0'/0/2");
      expect(wallet.path).toBe("m/44'/60'/0'/0/2");
      expect(wallet.privateKey).toBe(deriveEthereumKey(HARDHAT_MNEMONIC, wallet.path).privateKey);
    });

    test.each([[PATHS.BEE_WALLET], ["44'/60'/0'/0/1"], ["m/044'/060'/00'/00/01"]])(
      'refuses the Swarm node wallet at %s',
      (path) => {
        expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, path)).toThrow('Swarm node');
      }
    );

    test.each([
      [PATHS.RADICLE],
      [PATHS.IPFS],
      [PATHS.SWARM_PUBLISHER],
      [derivePublisherKey(TEST_MNEMONIC, 0).path],
      ["m/44'/73406'/7'/0/0"],
      ["m/044'/073406'/7'/0/0"],
      [PATHS.SWARM_ENCRYPTION],
      [siteEncryptionKeyPath('myapp.eth')],
      ["m/44'/73407'/0'/0'/0'"],
    ])('refuses the reserved path %s', (path) => {
      expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, path)).toThrow('reserved');
    });

    test('refuses every Freedom key namespace in PATHS outside the wallet coin type', () => {
      const namespaces = Object.values(PATHS).filter((p) => !p.startsWith("m/44'/60'/"));
      expect(namespaces.length).toBeGreaterThan(0);
      for (const namespace of namespaces) {
        expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, namespace)).toThrow('reserved');
        expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, `${namespace}/0'`)).toThrow('reserved');
      }
    });

    test("refuses the site encryption key's own path, so it can never sign", () => {
      const path = siteEncryptionKeyPath('myapp.eth');
      expect(deriveSiteEncryptionKey(HARDHAT_MNEMONIC, 'myapp.eth').path).toBe(path);
      expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, path)).toThrow('reserved');
    });

    test('isReservedWalletPath is true exactly where a well-formed path is refused', () => {
      const paths = [
        PATHS.BEE_WALLET,
        "m/044'/060'/00'/00/01",
        ...Object.values(PATHS).filter((p) => !p.startsWith("m/44'/60'/")),
        derivePublisherKey(TEST_MNEMONIC, 0).path,
        siteEncryptionKeyPath('myapp.eth'),
        "m/44'/73406'/7'/0/0",
        "m/44'/60'/0'/0/0",
        "m/44'/60'/0'/0/2",
        "44'/60'/3'/0/0",
        "m/44'/734060'/0'",
      ];
      for (const path of paths) {
        let refused = false;
        try {
          deriveWalletAtPath(HARDHAT_MNEMONIC, path);
        } catch {
          refused = true;
        }
        expect([path, isReservedWalletPath(path)]).toEqual([path, refused]);
      }
      // A malformed path isn't reserved: it is refused for its shape.
      expect(isReservedWalletPath('m/44/x')).toBe(false);
      expect(isReservedWalletPath(null)).toBe(false);
    });

    test('does not refuse a coin type that only starts with a reserved number', () => {
      expect(deriveWalletAtPath(HARDHAT_MNEMONIC, "m/44'/734060'/0'").path).toBe(
        "m/44'/734060'/0'"
      );
    });

    test('throws on an invalid mnemonic or path', () => {
      expect(() => deriveWalletAtPath('invalid', "m/44'/60'/0'/0/2")).toThrow('Invalid mnemonic');
      expect(() => deriveWalletAtPath(HARDHAT_MNEMONIC, 'nope')).toThrow('Enter a path like');
    });
  });

  describe('BIP-39 passphrase', () => {
    // The official BIP-39 vector (trezor/python-mnemonic vectors.json).
    const VECTOR_SEED =
      'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04';
    const MAIN_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
    const MAIN_ADDRESS_TREZOR = '0x9c32F71D4DB8Fb9e1A58B0a80dF79935e7256FA6';
    const SECRET = { mnemonic: TEST_MNEMONIC, passphrase: 'TREZOR' };
    const hex = (bytes) => Buffer.from(bytes).toString('hex');

    test('the seed matches the official vector', () => {
      expect(hex(getSeed(SECRET))).toBe(VECTOR_SEED);
    });

    test('the two libraries in use give the same wallet', () => {
      expect(deriveEthereumKey(SECRET, PATHS.USER_WALLET).address).toBe(MAIN_ADDRESS_TREZOR);
      // ethers derives secp256k1 keys and scure the seed for Ed25519 ones.
      expect(hex(getSeed(SECRET))).toBe(
        Mnemonic.fromPhrase(TEST_MNEMONIC, 'TREZOR').computeSeed().slice(2)
      );
    });

    test('a bare string and an empty passphrase are the same seed', () => {
      const bare = deriveAllKeys(TEST_MNEMONIC);
      const empty = deriveAllKeys({ mnemonic: TEST_MNEMONIC, passphrase: '' });
      const missing = deriveAllKeys({ mnemonic: TEST_MNEMONIC });

      expect(bare.userWallet.address).toBe(MAIN_ADDRESS);
      expect(empty.userWallet.address).toBe(MAIN_ADDRESS);
      expect(missing.userWallet.address).toBe(MAIN_ADDRESS);
    });

    test('changes every key derived from the seed', () => {
      const without = deriveAllKeys(TEST_MNEMONIC);
      const withIt = deriveAllKeys(SECRET);

      expect(withIt.userWallet.address).toBe(MAIN_ADDRESS_TREZOR);
      expect(withIt.beeWallet.address).not.toBe(without.beeWallet.address);
      expect(hex(withIt.radicleKey.publicKey)).not.toBe(hex(without.radicleKey.publicKey));
      expect(hex(withIt.ipfsKey.publicKey)).not.toBe(hex(without.ipfsKey.publicKey));
      expect(deriveUserWallet(SECRET, 3).address).not.toBe(
        deriveUserWallet(TEST_MNEMONIC, 3).address
      );
      expect(derivePublisherKey(SECRET, 0).address).not.toBe(
        derivePublisherKey(TEST_MNEMONIC, 0).address
      );
      expect(deriveWalletAtPath(SECRET, "m/44'/60'/0'/0/2").address).not.toBe(
        deriveWalletAtPath(TEST_MNEMONIC, "m/44'/60'/0'/0/2").address
      );
    });

    test.each([
      ['a trailing space', 'TREZOR '],
      ['a leading space', ' TREZOR'],
      ['different case', 'trezor'],
    ])('%s gives a different wallet, so it must never be cleaned up', (_label, passphrase) => {
      expect(deriveUserWallet({ mnemonic: TEST_MNEMONIC, passphrase }, 0).address).not.toBe(
        MAIN_ADDRESS_TREZOR
      );
    });

    test('composed and decomposed Unicode give the same wallet', () => {
      const composed = deriveAllKeys({ mnemonic: TEST_MNEMONIC, passphrase: 'caf\u00e9' });
      const decomposed = deriveAllKeys({ mnemonic: TEST_MNEMONIC, passphrase: 'cafe\u0301' });

      expect(composed.userWallet.address).toBe(decomposed.userWallet.address);
      expect(hex(composed.radicleKey.publicKey)).toBe(hex(decomposed.radicleKey.publicKey));
    });

    test('changes each site encryption key too', () => {
      const withIt = deriveSiteEncryptionKey(SECRET, 'myapp.eth');
      expect(withIt.privateKey).not.toBe(
        deriveSiteEncryptionKey(TEST_MNEMONIC, 'myapp.eth').privateKey
      );
      expect(withIt.privateKey).toBe(
        deriveEthereumKey(SECRET, siteEncryptionKeyPath('myapp.eth')).privateKey
      );
    });

    test('changes each site publisher key too, and no passphrase keeps the pinned one', () => {
      const withIt = deriveSitePublisherKey(SECRET, 'myapp.eth', 0);
      expect(withIt.address).not.toBe('0x503f3954CD2F37dc3d30C870BB0bfCAcEbe280e1');
      expect(withIt.privateKey).toBe(
        deriveEthereumKey(SECRET, sitePublisherKeyPath('myapp.eth', 0)).privateKey
      );
      expect(
        deriveSitePublisherKey({ mnemonic: TEST_MNEMONIC, passphrase: '' }, 'myapp.eth', 0).address
      ).toBe('0x503f3954CD2F37dc3d30C870BB0bfCAcEbe280e1');
    });

    test.each([
      ['a lone low surrogate', '\udc00x'],
      ['a lone high surrogate', 'x\ud800'],
      ['a reversed pair', '\udc00\ud800'],
    ])('refuses %s everywhere, so a preview never shows an unusable wallet', (_l, p) => {
      const secret = { mnemonic: TEST_MNEMONIC, passphrase: p };
      const message = 'Passphrase contains a character that cannot be used';
      // ethers alone would answer an address here; @scure/bip39 would throw.
      expect(() => deriveUserWallet(secret, 0)).toThrow(message);
      expect(() => deriveWalletAtPath(secret, "m/44'/60'/0'/0/2")).toThrow(message);
      expect(() => deriveAllKeys(secret)).toThrow(message);
      expect(() => getSeed(secret)).toThrow(message);
    });

    test('accepts a well-formed surrogate pair (an emoji)', () => {
      const secret = { mnemonic: TEST_MNEMONIC, passphrase: '\ud83d\udd11' };
      expect(deriveAllKeys(secret).userWallet.address).toBe(deriveUserWallet(secret, 0).address);
    });

    test('still refuses reserved paths', () => {
      expect(() => deriveWalletAtPath(SECRET, PATHS.BEE_WALLET)).toThrow('Swarm node');
      expect(() => deriveWalletAtPath(SECRET, "m/44'/73406'/0'/0/0")).toThrow('reserved');
    });

    test('refuses an invalid seed or a passphrase that is not text', () => {
      expect(() => deriveAllKeys({ mnemonic: 'invalid', passphrase: 'x' })).toThrow(
        'Invalid mnemonic'
      );
      expect(() => deriveAllKeys(null)).toThrow('Invalid mnemonic');
      expect(() => deriveAllKeys({ mnemonic: TEST_MNEMONIC, passphrase: 1 })).toThrow(
        'Passphrase must be text'
      );
    });
  });
});

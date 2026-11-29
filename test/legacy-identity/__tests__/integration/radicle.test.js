/**
 * Integration test: Radicle key injection
 *
 * Tests that a derived Ed25519 key is written as the Radicle key files and
 * config, and that its identity is derived as expected.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { deriveAllKeys } = require('../../derivation');
const { createRadicleIdentity } = require('../../formats');
const { injectRadicleKey } = require('../../injection');

// Test mnemonic
const TEST_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('Radicle Integration', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radicle-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('nodeId matches the DID suffix', () => {
    const keys = deriveAllKeys(TEST_MNEMONIC);
    const expectedIdentity = createRadicleIdentity(
      keys.radicleKey.privateKey,
      keys.radicleKey.publicKey,
      'TestNode'
    );

    // Verify that nodeId is correctly derived from DID
    // DID format: did:key:z6Mk...
    // nodeId format: z6Mk... (same without "did:key:" prefix)
    expect(expectedIdentity.did).toBe('did:key:' + expectedIdentity.nodeId);
    expect(expectedIdentity.nodeId.startsWith('z6Mk')).toBe(true);
  });

  test('key files have correct format', () => {
    const keys = deriveAllKeys(TEST_MNEMONIC);

    injectRadicleKey(tempDir, keys.radicleKey.privateKey, keys.radicleKey.publicKey, 'TestNode');

    // Check private key format
    const privateKey = fs.readFileSync(path.join(tempDir, 'keys', 'radicle'), 'utf-8');
    expect(privateKey).toContain('-----BEGIN OPENSSH PRIVATE KEY-----');
    expect(privateKey).toContain('-----END OPENSSH PRIVATE KEY-----');

    // Check public key format
    const publicKey = fs.readFileSync(path.join(tempDir, 'keys', 'radicle.pub'), 'utf-8');
    expect(publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ TestNode\n$/);

    // Check config file
    const config = JSON.parse(fs.readFileSync(path.join(tempDir, 'config.json'), 'utf-8'));
    expect(config.node.alias).toBe('TestNode');
  });

  test('private key has correct permissions', () => {
    const keys = deriveAllKeys(TEST_MNEMONIC);

    injectRadicleKey(tempDir, keys.radicleKey.privateKey, keys.radicleKey.publicKey, 'TestNode');

    const stats = fs.statSync(path.join(tempDir, 'keys', 'radicle'));
    // Check that only owner has read/write (0o600 = 384 in decimal)
    // Note: On Windows, file permissions work differently
    if (process.platform !== 'win32') {
      const mode = stats.mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  test('custom alias is written to the native profile', () => {
    const keys = deriveAllKeys(TEST_MNEMONIC);

    injectRadicleKey(tempDir, keys.radicleKey.privateKey, keys.radicleKey.publicKey, 'MyCustomAlias');

    const config = JSON.parse(fs.readFileSync(path.join(tempDir, 'config.json'), 'utf-8'));

    expect(config.node.alias).toBe('MyCustomAlias');
  });
});

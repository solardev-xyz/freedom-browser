/**
 * The pinned reference identity-manager's test-only did:key adapter
 * (reference-vault-meta-hooks.js `radicleDid`) models the core's
 * keys.radicle_did: the vector's key file gives the vector's DID, and a key
 * that isn't exactly 32 bytes is refused, so the reference's readRadicleDid
 * answers null for a malformed key file, as it did through the core.
 */

const { radicleDid } = require('./reference-vault-meta-hooks');

// freedom-core vectors/fixtures/radicle-openssh.json, abandon-12.
const PUBLIC_KEY_FILE_BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIB+8GdHjhvmWnF55Jdcc5bMys5nuYysX9HQ6MkiCPiSL';
const DID = 'did:key:z6Mkgb93MjdiDEUrHVCY2X4EfaSwzoFCorViqqPnjoQX8gAn';

function rawKey() {
  const blob = Buffer.from(PUBLIC_KEY_FILE_BLOB, 'base64');
  const offset = 4 + blob.readUInt32BE(0);
  return blob.subarray(offset + 4, offset + 4 + blob.readUInt32BE(offset));
}

describe('reference radicleDid', () => {
  test("the vector's public key gives the vector's DID", async () => {
    expect(rawKey()).toHaveLength(32);
    await expect(radicleDid(rawKey())).resolves.toBe(DID);
  });

  test.each([0, 31, 33])('a %i-byte key is refused, as the core refuses it', async (length) => {
    await expect(radicleDid(Buffer.alloc(length, 1))).rejects.toMatchObject({
      code: 'invalid_argument',
      message: 'Invalid public key',
    });
  });
});
